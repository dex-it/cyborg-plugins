// Единственный писатель кнопок (FR-15012, FR-12014): окно «Кнопки», канал `commands:save`, меню полосы и инструменты сессий идут через те же проверки
// и сжатие слоя. Перенос src/main/buttons-service.ts ai-cyborg (0406ec7). Окну и инструментам не доверяют: слой проверяется заново, файлы,
// изменившиеся после открытия окна, не затираются, а отмена снимает только запись своего вызова.

import { canonicalJson, checkLayer, MAX_COMMANDS_TEXT, resolveBar, sameEntry, sameLabel, type ButtonIssue, type FileLayer } from './commands.ts';
import {
  addButton,
  addLaunchButton,
  buttonsView,
  layerCtx,
  promptsProblem,
  renameButton,
  resetField,
  setBuiltinPrompt,
  setDisabled,
  setFields,
  updateLaunchButton,
  validateButtonCall,
  type BarPatch,
  type ButtonCall,
  type ButtonsState,
  type OpResult,
} from './buttons.ts';
import { BUILTIN_LAUNCH, compactPrompts, DEFAULT_PROMPTS, MAX_PROMPTS_TEXT, parseLaunchButtons, type LaunchPlace, type PromptId } from './prompts.ts';
import type { FileRead } from './stores.ts';

/** Снимок файлов действий слоя (фича 22): окно передаёт его, когда действия есть. */
export interface LayerSnapshot {
  commands: string;
  actions: string;
}

export interface ButtonsSaveRequest {
  scope: FileLayer;
  commands: unknown[];
  prompts?: Record<string, unknown>;
  actions?: unknown[];
  /** `project` - проект, чей слой читало окно: выбран другой - отказ. */
  base: { commands: unknown; prompts?: unknown; actions?: LayerSnapshot; project?: string };
}

export interface ButtonsSaveReply {
  error?: string;
  issues?: ButtonIssue[];
  warnings?: ButtonIssue[];
  approvalsFailed?: true;
}

/** Что сделала сессия: из этого полоса вызвавшей сессии строит уведомление с отменой (FR-12014). */
export interface ButtonsNotice {
  verb: 'added' | 'changed' | 'disabled' | 'enabled';
  place: ButtonCall['place'];
  label: string;
  hotkey?: string;
  took?: string[];
  undo: number;
  layer: 'workspace' | 'all';
}

export const UNDO_LOG_MAX = 50;
export const NOT_OPEN = 'Проект не выбран';
const OTHER_PROJECT = 'Выбран другой проект: откройте окно «Кнопки» заново';
const CHANGED = 'Кнопки изменились на диске после открытия окна';

/** Слой проекта: раздел `commands` файла проекта. */
export interface ProjectCommands {
  readonly id: string;
  readonly name: string;
  readonly commands: unknown;
  /** Файл проекта есть, но негоден: слой пуст, запись откажет. */
  readonly problem?: string;
}

export interface ProjectLayer {
  /** Слой выбранного проекта, с `id` - названного; проекта нет или писать ему некуда - `null`. */
  read(id?: string): Promise<ProjectCommands | null>;
  save(id: string, commands: unknown[]): Promise<void>;
}

export interface ButtonsDeps {
  commands: { read(): Promise<FileRead>; saveCommands(commands: unknown[]): Promise<void> };
  prompts: { read(): Promise<FileRead>; savePrompts(prompts: Record<string, unknown>): Promise<void> };
  project: ProjectLayer;
  mac: boolean;
  /** Инструмент сессии записал кнопку. */
  announce?(sessionId: string, notice: ButtonsNotice): void;
}

interface JournalEntry {
  file: 'bar' | 'prompts';
  layer: FileLayer;
  /** Проект слоя: отмена пишет в тот же файл, что и вызов, даже если выбран уже другой. */
  project?: string;
  /** Ключ записи: подпись кнопки полосы, id встроенного промпта или «место:подпись» своей кнопки запуска. */
  key: string;
  oldKey?: string;
  before: unknown;
  after: unknown;
  beforeIndex: number;
  done: boolean;
}

interface Current {
  state: ButtonsState;
  project: ProjectCommands | null;
  /** Сбой общего файла кнопок: мешает кнопкам полосы. */
  problem?: string;
  /** Сбой prompts.json: мешает кнопкам запуска, полоса его не касается. */
  promptsProblem?: string;
  promptsRaw: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const norm = (value: unknown): string => canonicalJson(value ?? null) ?? 'null';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const joined = (issues: ButtonIssue[]): string => issues.map((i) => i.message).join('\n');
const labelAt = (entries: readonly unknown[], label: string): number => entries.findIndex((e) => isRecord(e) && typeof e.label === 'string' && sameLabel(e.label, label));
const ORIGIN = { builtin: 'builtin', global: 'all', workspace: 'workspace' } as const;
const VERBS = { added: 'добавлена', changed: 'изменена', disabled: 'выключена', enabled: 'включена' } as const;

/** Реплика от модели: «!» - команда оболочки без запроса разрешения, отказ; «/» - команда Claude Code, только вставка без Enter. */
function modelText(text: string, submit: boolean): { refuse: string } | { submit: boolean; note?: string } {
  const trimmed = text.trim();
  if (trimmed.startsWith('!')) return { refuse: 'реплика не может начинаться с «!»: Claude Code выполнил бы её как команду оболочки без запроса разрешения' };
  if (trimmed.startsWith('/')) return { submit: false, note: 'текст начинается с «/»: кнопка только вставляет, Enter нажмите сами' };
  return { submit };
}

// Кнопка от инструмента остаётся надолго: ведущий «#» судится строже предложений модели.
function toolText(text: string, submit: boolean): { refuse: string } | { submit: boolean; note?: string } {
  const filtered = modelText(text, submit);
  if ('refuse' in filtered || !text.trim().startsWith('#')) return filtered;
  return { submit: false, note: 'текст начинается с «#»: кнопка только вставляет, Enter нажмите сами' };
}

export class ButtonsService {
  readonly #deps: ButtonsDeps;
  /** Записи по одной: сверка с диском и запись не перемежаются с другой записью плагина. */
  #chain: Promise<unknown> = Promise.resolve();
  readonly #journal = new Map<number, JournalEntry>();
  #nextUndo = 1;

  constructor(deps: ButtonsDeps) {
    this.#deps = deps;
  }

  /** Запись из окна: слой и, в общем слое, файл промптов. base - файлы, как их прочитало окно: расхождение - отказ. */
  save(request: unknown): Promise<ButtonsSaveReply> {
    return this.#serial(() => this.#save(request));
  }

  /** commands:save: текст JSON одного слоя. */
  saveText(text: unknown, scope: unknown): Promise<{ error?: string; issues?: ButtonIssue[] }> {
    return this.#serial(async () => {
      if (typeof text !== 'string' || text.length > MAX_COMMANDS_TEXT) return { error: 'Некорректный текст кнопок' };
      if (scope !== 'global' && scope !== 'workspace') return { error: 'Неизвестный набор кнопок' };
      let raw: unknown;
      try {
        raw = JSON.parse(text) as unknown;
      } catch (error) {
        return { error: `Не JSON: ${messageOf(error)}` };
      }
      const current = await this.#current();
      const prepared = this.#prepare(current, scope, raw);
      if ('error' in prepared) return prepared;
      try {
        await this.#writeBar(scope, prepared.entries, current.project?.id);
      } catch (error) {
        return { error: messageOf(error) };
      }
      return {};
    });
  }

  /** Выключение из меню полосы: та же операция, что у инструмента, без уведомления. */
  apply(request: unknown): Promise<{ error?: string }> {
    return this.#serial(async () => {
      if (!isRecord(request) || request.op !== 'disable') return { error: 'Некорректный запрос кнопок' };
      const call = validateButtonCall('disable_button', { place: request.place, label: request.label, layer: request.layer === 'global' ? 'all' : request.layer, disabled: request.disabled });
      if (typeof call === 'string') return { error: call };
      try {
        await this.#run('disable_button', call);
      } catch (error) {
        return { error: messageOf(error) };
      }
      return {};
    });
  }

  // ---------- инструменты ----------

  list(): Promise<string> {
    return this.#serial(() => this.#list());
  }

  add(sessionId: string, args: unknown): Promise<string> {
    return this.#tool(sessionId, 'add_button', args);
  }

  update(sessionId: string, args: unknown): Promise<string> {
    return this.#tool(sessionId, 'update_button', args);
  }

  disable(sessionId: string, args: unknown): Promise<string> {
    return this.#tool(sessionId, 'disable_button', args);
  }

  #tool(sessionId: string, name: string, args: unknown): Promise<string> {
    return this.#serial(async () => {
      const call = validateButtonCall(name, args);
      if (typeof call === 'string') throw new Error(`${name}: ${call}`);
      const done = await this.#run(name, call);
      this.#deps.announce?.(sessionId, done.notice);
      return done.message;
    });
  }

  /** Снимает только запись этого вызова: если запись с тех пор менялась, отмена отказывает, а не затирает чужую правку. */
  undo(id: unknown): Promise<{ error?: string }> {
    return this.#serial(async () => {
      try {
        return await this.#undo(id);
      } catch (error) {
        return { error: messageOf(error) };
      }
    });
  }

  // ---------- состояние и запись слоя ----------

  #serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(job, job);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  async #current(projectId?: string): Promise<Current> {
    const global = await this.#deps.commands.read();
    const prompts = await this.#deps.prompts.read();
    const project = await this.#deps.project.read(projectId);
    return {
      state: { commands: { global: global.raw, workspace: project?.commands }, prompts: prompts.raw, hasWorkspace: project !== null, mac: this.#deps.mac },
      project,
      promptsRaw: prompts.raw,
      ...(global.problem && { problem: global.problem }),
      ...(prompts.problem && { promptsProblem: prompts.problem }),
    };
  }

  /** Проверка и сжатие слоя до записи: отказ - issues, файлы не меняются. */
  #prepare(current: Current, layer: FileLayer, raw: unknown): { entries: unknown[] } | { error: string; issues?: ButtonIssue[] } {
    if (layer === 'workspace' && !current.project) return { error: NOT_OPEN };
    if (layer === 'workspace' && current.project?.problem) return { error: current.project.problem };
    if (current.problem) return { error: current.problem };
    if (JSON.stringify(raw ?? null).length > MAX_COMMANDS_TEXT) return { error: 'Некорректный текст кнопок' };
    const checked = checkLayer(layer, raw, current.state.commands, this.#deps.mac);
    return checked.ok ? { entries: checked.entries } : { error: joined(checked.issues), issues: checked.issues };
  }

  #writeBar(layer: FileLayer, entries: unknown[], projectId: string | undefined): Promise<void> {
    if (layer === 'global') return this.#deps.commands.saveCommands(entries);
    if (projectId === undefined) return Promise.reject(new Error(NOT_OPEN));
    return this.#deps.project.save(projectId, entries);
  }

  async #save(request: unknown): Promise<ButtonsSaveReply> {
    if (!isRecord(request) || !Array.isArray(request.commands) || !isRecord(request.base)) return { error: 'Некорректный запрос кнопок' };
    const { scope, commands, prompts, base } = request;
    if (scope !== 'global' && scope !== 'workspace') return { error: 'Неизвестный набор кнопок' };
    if (scope === 'workspace' && prompts !== undefined) return { error: 'Кнопки запуска сессий правятся только во всех проектах' };
    if (prompts !== undefined && !isRecord(prompts)) return { error: 'Некорректный текст промптов' };
    const current = await this.#current();
    if (scope === 'workspace' && !current.project) return { error: NOT_OPEN };
    if (scope === 'workspace' && typeof base.project === 'string' && base.project !== current.project?.id) return { error: OTHER_PROJECT };
    if (norm(current.state.commands[scope]) !== norm(base.commands)) return { error: CHANGED };
    const wantPrompts = isRecord(prompts) ? compactPrompts(prompts) : undefined;
    if (wantPrompts !== undefined) {
      if (norm(current.promptsRaw) !== norm(base.prompts)) return { error: CHANGED };
      if (JSON.stringify(wantPrompts).length > MAX_PROMPTS_TEXT) return { error: 'Некорректный текст промптов' };
    }
    const prepared = this.#prepare(current, scope, commands);
    if ('error' in prepared) return prepared;
    const changed = wantPrompts !== undefined && norm(wantPrompts) !== norm(compactPrompts(isRecord(current.promptsRaw) ? current.promptsRaw : {}));
    if (changed) {
      if (current.promptsProblem) return { error: current.promptsProblem };
      const problem = promptsProblem(wantPrompts);
      if (problem) return { error: problem, issues: parseLaunchButtons(wantPrompts).issues };
    }
    try {
      await this.#writeBar(scope, prepared.entries, current.project?.id);
      if (changed) await this.#deps.prompts.savePrompts(wantPrompts);
    } catch (error) {
      return { error: messageOf(error) };
    }
    return {};
  }

  // ---------- список ----------

  async #list(): Promise<string> {
    const { state, project, problem, promptsProblem: badPrompts } = await this.#current();
    const layer: FileLayer = state.hasWorkspace ? 'workspace' : 'global';
    const view = buttonsView(state, layer);
    const entryLayers = (label: string): ('all' | 'workspace')[] =>
      (['global', 'workspace'] as const).filter((l) => Array.isArray(state.commands[l]) && labelAt(state.commands[l] as unknown[], label) >= 0).map((l) => (l === 'global' ? 'all' : 'workspace'));
    const problems = [problem, project?.problem, badPrompts].filter(Boolean);
    const out: Record<string, unknown> = { workspace: project?.name ?? null, layer: state.hasWorkspace ? 'workspace' : 'all', ...(problems.length ? { problems } : {}) };
    for (const group of view.groups) {
      out[group.place] = group.rows.map((r) => {
        const changed = r.kind === 'bar' ? entryLayers(r.label) : r.from.text === 'global' && r.builtinId ? ['all'] : [];
        return {
          label: r.label,
          [r.kind === 'bar' ? 'text' : 'prompt']: r.text,
          ...(r.kind === 'bar' ? { submit: r.submit } : {}),
          ...(r.hotkey ? { hotkey: r.hotkey } : {}),
          ...(r.description ? { description: r.description } : {}),
          origin: ORIGIN[r.origin],
          ...(r.disabled ? { disabled: true } : {}),
          ...(changed.length ? { changed_in: changed } : {}),
          ...(r.hotkeyLostTo ? { hotkey_given_to: r.hotkeyLostTo } : {}),
          ...(r.issue ? { problem: r.issue } : {}),
        };
      });
    }
    return JSON.stringify(out, null, 1);
  }

  // ---------- одна операция ----------

  /** Одна операция над одной записью одного слоя; отказ - исключение с названием кнопки и поля. */
  async #run(name: string, call: ButtonCall): Promise<{ message: string; notice: ButtonsNotice }> {
    const { place, label } = call;
    if (place === 'tree' || call.kind !== undefined || call.mode !== undefined) throw new Error(`«${label}», place: действий дерева и консольных команд здесь нет: нет файла действий`);
    const current = await this.#current();
    const { state } = current;
    const bad = place === 'bar' ? current.problem : current.promptsProblem;
    if (bad) throw new Error(bad);
    const refuse = (field: string, reason: string): never => {
      throw new Error(`«${label}», ${field}: ${reason}`);
    };
    if (place !== 'bar') return this.#runLaunch(name, call, current);
    const layer: FileLayer = call.layer === 'all' ? 'global' : 'workspace';
    if (layer === 'workspace' && !state.hasWorkspace) refuse('layer', NOT_OPEN);
    if (layer === 'workspace' && current.project?.problem) throw new Error(current.project.problem);
    const own = state.commands[layer];
    const ownCheck = checkLayer(layer, own ?? [], state.commands, state.mac);
    if (!ownCheck.ok) refuse('слой', `в слое есть негодные записи, поправьте их в окне «Кнопки…»: ${joined(ownCheck.issues)}`);
    const ctx = layerCtx(state, layer);
    const all = resolveBar(state.commands, state.mac).rows;
    const existing = all.find((r) => sameLabel(r.label, label));
    let notes: string[] = [];
    let result: OpResult;
    let verb: ButtonsNotice['verb'] = 'changed';
    let finalLabel = existing?.label ?? label;
    const text = call.text;
    if (text !== undefined) {
      const filtered = toolText(text, call.submit ?? false);
      if ('refuse' in filtered) refuse('text', filtered.refuse);
    }
    if (name === 'add_button') {
      if (existing) refuse('label', `кнопка «${existing.label}» уже есть (${ORIGIN[existing.origin]}): поменять её - update_button, включить - disable_button с disabled: false`);
      if (text === undefined) refuse('text', 'нужен text');
      const filtered = toolText(text as string, call.submit ?? false) as { submit: boolean; note?: string };
      if (filtered.note) notes.push(filtered.note);
      result = addButton(ctx, { label, text: text as string, submit: filtered.submit, ...(call.hotkey ? { hotkey: call.hotkey } : {}), ...(call.description ? { description: call.description } : {}) });
      verb = 'added';
    } else if (name === 'update_button') {
      if (!existing) return refuse('label', 'кнопки нет: завести её - add_button');
      let entries: unknown[] = ctx.entries;
      let at = ctx;
      const step = (op: OpResult): void => {
        if (!op.ok) refuse(op.field ?? 'label', op.error);
        entries = (op as { entries: unknown[] }).entries;
        at = { ...ctx, entries };
      };
      if (call.newLabel !== undefined) {
        const renamed = renameButton(at, label, call.newLabel);
        if (!renamed.ok) refuse('new_label', 'подпись унаследованной кнопки не меняется: заведите новую - add_button, а эту выключите - disable_button');
        step(renamed);
        finalLabel = call.newLabel;
      }
      // У кнопки полосы проверка вызова пускает в reset только прежние поля.
      for (const field of call.reset ?? []) step(resetField(at, finalLabel, field as 'text' | 'submit' | 'hotkey' | 'description'));
      const patch: BarPatch = {};
      if (text !== undefined) {
        const filtered = toolText(text, call.submit ?? false) as { submit: boolean; note?: string };
        patch.text = text;
        patch.submit = filtered.submit || undefined;
        if (filtered.note) notes.push(filtered.note);
        else if (!filtered.submit) notes.push('кнопка только вставляет текст: Enter нажмите сами (submit: true отправляет с Enter)');
      } else if (call.submit !== undefined) {
        const filtered = toolText(existing.text, call.submit) as { submit: boolean; note?: string };
        patch.submit = filtered.submit;
        if (filtered.note) notes.push(filtered.note);
      }
      if (call.hotkey !== undefined) patch.hotkey = call.hotkey;
      if (call.description !== undefined) patch.description = call.description;
      if (Object.keys(patch).length) step(setFields(at, finalLabel, patch));
      result = { ok: true, entries };
    } else {
      if (!existing) return refuse('label', 'кнопки нет');
      const off = call.disabled ?? true;
      result = setDisabled(ctx, label, off);
      verb = off ? 'disabled' : 'enabled';
    }
    if (!result.ok) return refuse(result.field ?? 'label', result.error);
    const prepared = this.#prepare(current, layer, result.entries);
    if ('error' in prepared) {
      const first = prepared.issues?.[0];
      if (first) refuse(first.field ?? 'запись', first.message);
      throw new Error(prepared.error);
    }
    const before = labelAt(ctx.entries, label);
    const afterIndex = labelAt(prepared.entries, finalLabel);
    await this.#writeBar(layer, prepared.entries, current.project?.id);
    const undo = this.#remember({
      file: 'bar',
      layer,
      ...(layer === 'workspace' && current.project && { project: current.project.id }),
      key: finalLabel,
      ...(finalLabel !== label ? { oldKey: label } : {}),
      before: before >= 0 ? ctx.entries[before] : undefined,
      after: afterIndex >= 0 ? prepared.entries[afterIndex] : undefined,
      beforeIndex: before >= 0 ? before : ctx.entries.length,
      done: false,
    });
    const after = resolveBar({ global: layer === 'global' ? prepared.entries : state.commands.global, workspace: layer === 'workspace' ? prepared.entries : state.commands.workspace }, state.mac).rows;
    const row = after.find((r) => sameLabel(r.label, finalLabel));
    const lostBefore = new Set(all.filter((r) => r.hotkeyLostTo).map((r) => r.label));
    const took = row && !row.disabled ? (row.hotkeyTakenFrom ?? []).filter((l) => !lostBefore.has(l)) : [];
    const hotkey = row && !row.disabled && !row.hotkeyLostTo ? row.hotkey : undefined;
    const where = layer === 'global' ? 'во всех проектах' : 'в этом проекте';
    if (took.length) notes = [...notes, `сочетание ${hotkey} забрано у ${took.map((l) => `«${l}»`).join(', ')}`];
    return {
      message: [`Кнопка «${finalLabel}» ${VERBS[verb]} ${where}.`, ...notes].join(' '),
      notice: { verb, place, label: finalLabel, ...(hotkey ? { hotkey } : {}), ...(took.length ? { took } : {}), undo, layer: call.layer },
    };
  }

  async #runLaunch(name: string, call: ButtonCall, current: Current): Promise<{ message: string; notice: ButtonsNotice }> {
    const { place, label } = call;
    const { state, promptsRaw } = current;
    const refuse = (field: string, reason: string): never => {
      throw new Error(`«${label}», ${field}: ${reason}`);
    };
    const resetOf = (field: string): ('text' | 'description')[] => {
      const fields = call.reset ?? [];
      if (fields.some((f) => f !== 'text' && f !== 'description')) refuse(field, 'у кнопок запуска сбрасываются text и description');
      return fields as ('text' | 'description')[];
    };
    if (call.layer !== 'all') refuse('layer', 'кнопки MR, задачи и Jira бывают только во всех проектах: скажи это человеку и повтори с layer: "all"');
    for (const f of ['submit', 'hotkey'] as const) if (call[f] !== undefined) refuse(f, 'у кнопок запуска сессий этого поля нет');
    const lp = place as LaunchPlace;
    const builtin = BUILTIN_LAUNCH[lp].find((b) => sameLabel(b.label, label));
    const view = buttonsView(state, 'global').groups.find((g) => g.place === place)?.rows ?? [];
    const existing = view.find((r) => sameLabel(r.label, label));
    if (call.text !== undefined) {
      const filtered = modelText(call.text, false);
      if ('refuse' in filtered) refuse('text', filtered.refuse);
      if (call.text.trim().startsWith('#')) refuse('text', 'промпт не может начинаться с «#»: это команда Claude Code, а не задание сессии');
    }
    let next: Record<string, unknown> | null;
    let verb: ButtonsNotice['verb'] = 'changed';
    let key: string;
    let finalLabel = label;
    if (name === 'add_button') {
      if (existing) refuse('label', `кнопка «${existing.label}» уже есть (${ORIGIN[existing.origin]}): поменять её - update_button, включить - disable_button с disabled: false`);
      if (call.text === undefined) refuse('text', 'нужен text');
      next = addLaunchButton(promptsRaw, { place: lp, label, text: call.text as string, ...(call.description ? { description: call.description } : {}) });
      verb = 'added';
      key = `${place}:${label}`;
    } else if (builtin) {
      if (name === 'disable_button') return refuse('disabled', 'встроенные кнопки запуска не выключаются');
      if (call.newLabel !== undefined) refuse('new_label', 'подпись встроенной кнопки не меняется');
      key = builtin.id;
      const patch: { text?: string; description?: string } = {};
      for (const f of resetOf('reset')) patch[f] = DEFAULT_PROMPTS[builtin.id][f];
      if (call.text !== undefined) patch.text = call.text;
      if (call.description !== undefined) patch.description = call.description;
      next = setBuiltinPrompt(promptsRaw, builtin.id as PromptId, patch);
    } else {
      if (!existing) return refuse('label', 'кнопки нет: завести её - add_button');
      key = `${place}:${existing.label}`;
      if (name === 'disable_button') {
        const off = call.disabled ?? true;
        next = updateLaunchButton(promptsRaw, lp, existing.label, { disabled: off });
        verb = off ? 'disabled' : 'enabled';
      } else {
        const reset = resetOf('reset');
        if (reset.includes('text')) refuse('reset', 'у своей кнопки запуска нет нижнего слоя: text не сбрасывается, его задают или кнопку удаляют');
        next = updateLaunchButton(promptsRaw, lp, existing.label, { ...(reset.includes('description') ? { description: undefined } : {}), ...(call.text !== undefined ? { text: call.text } : {}), ...(call.description !== undefined ? { description: call.description } : {}), ...(call.newLabel !== undefined ? { label: call.newLabel } : {}) });
        if (call.newLabel !== undefined) finalLabel = call.newLabel;
      }
    }
    if (next === null) return refuse('label', 'кнопки нет');
    const wanted = compactPrompts(next);
    const problem = promptsProblem(wanted);
    if (problem) throw new Error(`«${label}»: ${problem}`);
    const list = (root: unknown): unknown[] => (isRecord(root) && Array.isArray(root.buttons) ? root.buttons : []);
    const read = (root: unknown, k: string): unknown => {
      if (!isRecord(root)) return undefined;
      return k.includes(':') ? list(root).find((item) => matchesLaunch(item, k)) : root[k];
    };
    await this.#deps.prompts.savePrompts(wanted);
    const finalKey = key.includes(':') ? `${place}:${finalLabel}` : key;
    const undo = this.#remember({
      file: 'prompts',
      layer: 'global',
      key: finalKey,
      ...(finalKey !== key ? { oldKey: key } : {}),
      before: read(promptsRaw, key),
      after: read(wanted, finalKey),
      beforeIndex: key.includes(':') ? Math.max(0, list(promptsRaw).findIndex((item) => matchesLaunch(item, key))) : 0,
      done: false,
    });
    return { message: `Кнопка запуска «${finalLabel}» ${VERBS[verb]} во всех проектах.`, notice: { verb, place, label: finalLabel, undo, layer: 'all' } };
  }

  // ---------- отмена ----------

  #remember(entry: JournalEntry): number {
    const id = this.#nextUndo++;
    this.#journal.set(id, entry);
    for (const old of [...this.#journal.keys()]) if (this.#journal.size > UNDO_LOG_MAX) this.#journal.delete(old);
    return id;
  }

  async #undo(id: unknown): Promise<{ error?: string }> {
    const rec = typeof id === 'number' ? this.#journal.get(id) : undefined;
    if (!rec) return { error: 'Отменять нечего: журнал вызова не сохранился' };
    if (rec.done) return { error: 'Уже отменено' };
    const changed = (label: string): { error: string } => ({ error: `Кнопку «${label}» изменили после вызова: отмена сняла бы ту правку, поправьте её в окне «Кнопки…»` });
    if (rec.file === 'bar') {
      const current = await this.#current(rec.project);
      const raw = current.state.commands[rec.layer];
      const list = Array.isArray(raw) ? (raw as unknown[]) : [];
      const at = labelAt(list, rec.key);
      if (!sameEntry(at >= 0 ? list[at] : undefined, rec.after)) return changed(rec.key);
      if (rec.oldKey !== undefined && labelAt(list, rec.oldKey) >= 0) return changed(rec.oldKey);
      const rest = at >= 0 ? list.filter((_e, i) => i !== at) : [...list];
      const slot = Math.min(rec.beforeIndex, rest.length);
      const restored = rec.before === undefined ? rest : [...rest.slice(0, slot), rec.before, ...rest.slice(slot)];
      const prepared = this.#prepare(current, rec.layer, restored);
      if ('error' in prepared) return { error: prepared.error };
      await this.#writeBar(rec.layer, prepared.entries, rec.project);
    } else {
      const { raw, problem } = await this.#deps.prompts.read();
      if (problem) return { error: problem };
      const root: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
      if (rec.key.includes(':')) {
        const list = Array.isArray(root.buttons) ? [...(root.buttons as unknown[])] : [];
        const at = list.findIndex((item) => matchesLaunch(item, rec.key));
        if (!sameEntry(at >= 0 ? list[at] : undefined, rec.after)) return changed(rec.key.split(':').slice(1).join(':'));
        if (at >= 0) list.splice(at, 1);
        if (rec.before !== undefined) list.splice(Math.min(rec.beforeIndex, list.length), 0, rec.before);
        root.buttons = list;
      } else {
        if (!sameEntry(root[rec.key], rec.after)) return changed(rec.key);
        if (rec.before === undefined) delete root[rec.key];
        else root[rec.key] = rec.before;
      }
      await this.#deps.prompts.savePrompts(compactPrompts(root));
    }
    rec.done = true;
    return {};
  }
}

/** Своя кнопка запуска по ключу «место:подпись». */
function matchesLaunch(item: unknown, key: string): boolean {
  const [place, ...label] = key.split(':');
  return isRecord(item) && item.place === place && typeof item.label === 'string' && sameLabel(item.label, label.join(':'));
}
