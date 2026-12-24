// Запуск действия по жесту человека (FR-22014, FR-22015, NFR-22002): вызывающий называет место, подпись и строку, остальное решается здесь.
// Перенос src/main/action-run.ts ai-cyborg (0406ec7): окно терминала открывает `cyborg.terminal` (`runTrusted` - без второго вопроса поставщика),
// фоновую команду - `ActionJobs`. Единственный путь консольной команды к исполнению - `runConsole`: без одобрения текста человеком запуска нет.

import type { ActionApprovals } from './action-approvals.ts';
import type { ActionJobs } from './action-jobs.ts';
import { findRecord, type ActionsView } from './action-layers.ts';
import { shellTemplateIssues, shownCommand, toShellScript } from './action-shell.ts';
import { PROJECT_ENTER_NOTE } from './commands.ts';
import { agentRefusal, agentText, baseName, checkRowPath, placeholdersIn, resolveValues, sendsWithEnter, staticReason, treeValues, type ValueCtx, type ValuePorts } from './action-values.ts';
import { applicable, type ActionPlace, type ActionRecord, type RowRef, type RunMode } from './actions.ts';
import { LABEL_MAX } from './commands.ts';

export type RunRequest = { place: ActionPlace; label: string; row?: RowRef; sessionId?: string; projectId?: string; remote?: boolean };
export type RunOutcome =
  | { agent: { text: string; submit: boolean; note?: string } }
  | { started: 'terminal' }
  | { started: 'job'; id: number }
  | { cancelled: true }
  | { refuse: string; job?: number };

export interface ConsentInfo {
  key: string;
  template: string;
  shown: string;
  cwd: string;
  mode: RunMode;
}

export interface RunnerDeps {
  /** Свежее чтение файлов слоёв. */
  view(req: RunRequest): Promise<ActionsView>;
  ctx(req: RunRequest): Promise<ValueCtx>;
  ports: ValuePorts;
  approvals: Pick<ActionApprovals, 'has' | 'approve'>;
  /** Окно «Выполнить команду?»; «Отмена», Escape и выгрузка - false. */
  confirm(info: ConsentInfo): Promise<boolean>;
  platform: string;
  /** Оболочка входа: значение `SHELL`. */
  shell(): Promise<string>;
  dirExists(dir: string): Promise<boolean>;
  terminal: {
    /** Почему окно терминала не открыть; `null` - можно. */
    unavailable(): Promise<string | null>;
    run(argv: string[], cwd: string): Promise<{ error?: string }>;
  };
  jobs: Pick<ActionJobs, 'start'>;
  notify?(text: string): void;
}

export const MISSING_RECORD = 'запись выключена или её нет';
export const COMMAND_CHANGED = 'Команда изменилась, пока вы решали: запуск отменён';
export const APPROVAL_NOT_SAVED = 'Одобрение не записано: следующий запуск спросит снова';
export const REMOTE_CONSOLE = 'в удалённой сессии консольных команд нет';
export const NOT_SH = 'оболочка не семейства sh';
export const NO_DIR = 'рабочий каталог не найден';
export const NO_PLATFORM = 'консольные команды есть на macOS и Linux';
export const BUSY = 'уже идёт';
export const BAD_REQUEST = 'неверный запрос запуска';
export const NO_ENTER = 'вставка без Enter: нужна открытая сессия';
export const DASH_FIRST = 'первое сообщение не может начинаться с -';

// Тот же перечень, что у «Запустить в терминале» (`viewer`): обёртка и скрипт команды написаны под sh.
const NOT_SH_SHELLS: ReadonlySet<string> = new Set(['fish', 'tcsh', 'csh', 'nu', 'xonsh', 'elvish', 'pwsh']);

const REQUEST_KEYS: ReadonlySet<string> = new Set(['place', 'label', 'row', 'sessionId', 'projectId', 'remote']);
const ROW_KEYS: ReadonlySet<string> = new Set(['root', 'rel', 'kind']);

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function validRow(v: unknown): RowRef | null {
  if (!isPlain(v) || Object.keys(v).some((k) => !ROW_KEYS.has(k))) return null;
  const { root, rel, kind } = v;
  if (typeof root !== 'string' || !root || typeof rel !== 'string' || !rel) return null;
  if (kind !== 'file' && kind !== 'dir' && kind !== 'root') return null;
  return { root, rel, kind };
}

/** Запрос запуска - только место, подпись, строка и номера; текст, каталог и значения в нём - отказ (NFR-22002). */
export function validateRunRequest(value: unknown): RunRequest | null {
  if (!isPlain(value) || Object.keys(value).some((k) => !REQUEST_KEYS.has(k))) return null;
  const { place, label, row, sessionId, projectId, remote } = value;
  if (place !== 'bar' && place !== 'tree') return null;
  if (typeof label !== 'string' || !label.trim() || label.length > LABEL_MAX) return null;
  if (sessionId !== undefined && !(typeof sessionId === 'string' && sessionId !== '')) return null;
  if (projectId !== undefined && typeof projectId !== 'string') return null;
  if (remote !== undefined && typeof remote !== 'boolean') return null;
  const req: RunRequest = { place, label };
  if (place === 'tree') {
    const parsed = validRow(row);
    if (!parsed) return null;
    req.row = parsed;
  } else if (row !== undefined) return null;
  if (sessionId !== undefined) req.sessionId = sessionId;
  if (projectId !== undefined) req.projectId = projectId;
  if (remote !== undefined) req.remote = remote;
  return req;
}

/** Окно ядра держит столько знаков: обрезанный текст скрыл бы часть команды, которую человек одобряет. */
export const CONSENT_MAX = 4000;
export const TOO_LONG = 'команда слишком длинна, чтобы показать её целиком в окне согласия';

// Знаки направления письма и прочие невидимые в имени файла переставили бы «Будет выполнено» на глаз.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const visible = (text: string): string => text.replace(HIDDEN, (c) => `\\u{${(c.codePointAt(0) as number).toString(16)}}`);

/** Строки окна согласия (FR-22015, §8): первой и по Escape - «Отмена». */
export function consentText(info: ConsentInfo): string {
  return [
    `Команда: ${visible(info.template)}`,
    `Будет выполнено: ${visible(info.shown)}`,
    `Каталог: ${visible(info.cwd)}`,
    `Режим: ${info.mode === 'terminal' ? 'В окне терминала' : 'В фоне'}`,
    '',
    'Команда выполнится с правами вашего пользователя и может изменить или удалить ваши данные. Запускайте только команду, которой доверяете.',
  ].join('\n');
}

const recordKey = (rec: ActionRecord): string => `${rec.place}\n${rec.label}`;

interface Plan {
  template: string;
  shell: string;
  script: string;
  args: string[];
  shown: string;
  cwd: string;
  mode: RunMode;
}
type Found = { rec: ActionRecord; ctx: ValueCtx } | { refuse: string };

export function createActionRunner(deps: RunnerDeps): { run(req: unknown): Promise<RunOutcome>; firstMessage(start: unknown): Promise<string> } {
  // Запись в работе: от проверок до запуска; повтор той же записи второго окна согласия не открывает (цель п.7.5, п.7.31).
  const inFlight = new Set<string>();

  async function lookup(req: RunRequest): Promise<Found> {
    const rec = findRecord(await deps.view(req), req.place, req.label);
    if (!rec) return { refuse: MISSING_RECORD };
    // Место и строка - из запроса, а не из того, что вернул ctx.
    const ctx: ValueCtx = { ...(await deps.ctx(req)), place: req.place, ...(req.row && { row: req.row }) };
    if (req.row) {
      if (!applicable(rec, { kind: req.row.kind, name: treeValues(req.row).name })) return { refuse: 'пункт не подходит этой строке' };
      const why = await checkRowPath(req.row, ctx.roots, ctx.session?.remote === true, deps.ports, ctx.session?.cwd);
      if (why) return { refuse: why };
    }
    return { rec, ctx };
  }

  /** Отказы консольной команды до окна согласия в порядке FR-22014; {pr} - после проверок без сети (цель п.7.31). */
  async function plan(req: RunRequest, rec: ActionRecord, ctx: ValueCtx): Promise<Plan | { refuse: string }> {
    // Дерево клонов удалённой сессии: пути строк - пути хоста, даже если саму вкладку главная часть не нашла.
    if (ctx.session?.remote || req.remote) return { refuse: REMOTE_CONSOLE };
    if (rec.place === 'bar' && !ctx.session) return { refuse: 'нет открытой сессии' };
    const names = placeholdersIn(rec.text, rec.place);
    const quoting = shellTemplateIssues(rec.text, names)[0];
    if (quoting) return { refuse: quoting };
    const offline = await resolveValues(names, ctx, deps.ports, true);
    if ('refuse' in offline) return offline;
    if (deps.platform !== 'linux' && deps.platform !== 'darwin') return { refuse: NO_PLATFORM };
    const shell = await deps.shell();
    if (NOT_SH_SHELLS.has(baseName(shell))) return { refuse: `${NOT_SH}: ${baseName(shell)}` };
    const mode: RunMode = rec.mode ?? 'terminal';
    if (mode === 'terminal') {
      const why = await deps.terminal.unavailable();
      if (why) return { refuse: why };
    }
    // Полоса - cwd сессии по хукам, у завершённой - последний известный (цель п.7.9); дерево - корень строки (п.7.3).
    const cwd = rec.place === 'tree' ? (ctx.row?.root ?? null) : (ctx.session?.cwd ?? null);
    if (!cwd || !(await deps.dirExists(cwd))) return { refuse: NO_DIR };
    let values = offline.values;
    if (names.includes('pr')) {
      const online = await resolveValues(['pr'], ctx, deps.ports, false);
      if ('refuse' in online) return online;
      values = { ...values, ...online.values };
    }
    const script = toShellScript(rec.text, values, names);
    if ('refuse' in script) return script;
    return { template: rec.text, shell, script: script.script, args: script.args, shown: shownCommand(rec.text, values, names), cwd, mode };
  }

  async function launch(rec: ActionRecord, p: Plan): Promise<RunOutcome> {
    if (p.mode === 'terminal') {
      const r = await deps.terminal.run([p.shell, '-lc', p.script, 'cyborg-action', ...p.args], p.cwd);
      return r.error ? { refuse: r.error } : { started: 'terminal' };
    }
    // Повтор - та же запись, та же подставленная команда и тот же каталог (цель п.6.7).
    const key = JSON.stringify([rec.place, rec.label, p.shown, p.cwd]);
    const r = deps.jobs.start({ key, label: rec.label, script: p.script, values: p.args, cwd: p.cwd });
    return 'busy' in r ? { refuse: BUSY, job: r.busy } : { started: 'job', id: r.id };
  }

  async function runConsole(req: RunRequest, rec: ActionRecord, ctx: ValueCtx): Promise<RunOutcome> {
    const key = recordKey(rec);
    if (inFlight.has(key)) return { cancelled: true };
    inFlight.add(key);
    try {
      const first = await plan(req, rec, ctx);
      if ('refuse' in first) return first;
      if (await deps.approvals.has(first.template)) return await launch(rec, first);
      const asked: ConsentInfo = { key, template: first.template, shown: first.shown, cwd: first.cwd, mode: first.mode };
      if (consentText(asked).length > CONSENT_MAX) return { refuse: TOO_LONG };
      const agreed = await deps.confirm(asked);
      if (!agreed) return { cancelled: true };
      // После «Выполнить» запись и значения - заново (D-38); каталог сверяется тоже (цель п.7.32), режим - действующий.
      const again = await lookup(req);
      if ('refuse' in again) return { refuse: again.refuse === MISSING_RECORD ? COMMAND_CHANGED : again.refuse };
      if (again.rec.kind !== 'console') return { refuse: COMMAND_CHANGED };
      const second = await plan(req, again.rec, again.ctx);
      if ('refuse' in second) return second;
      if (second.template !== first.template || second.shown !== first.shown || second.cwd !== first.cwd) return { refuse: COMMAND_CHANGED };
      if (!(await deps.approvals.approve([second.template]))) deps.notify?.(APPROVAL_NOT_SAVED);
      return await launch(again.rec, second);
    } finally {
      inFlight.delete(key);
    }
  }

  async function runAgent(rec: ActionRecord, ctx: ValueCtx): Promise<RunOutcome> {
    const why = await staticReason(rec, ctx, deps.ports);
    if (why) return { refuse: why };
    // Дерево проекта без сессии открывает новую сессию: первое сообщение - `firstMessage`.
    if (!ctx.session) return { refuse: 'нет открытой сессии' };
    const values = await resolveValues(placeholdersIn(rec.text, rec.place), ctx, deps.ports, false);
    if ('refuse' in values) return values;
    // Значения взяты заново: ветка могла смениться после проверки выше.
    const refused = agentRefusal(rec, values.values);
    if (refused) return { refuse: refused };
    return { agent: { text: agentText(rec, values.values), submit: sendsWithEnter(rec), ...(rec.holdEnter && { note: PROJECT_ENTER_NOTE }) } };
  }

  return {
    async run(raw: unknown): Promise<RunOutcome> {
      const req = validateRunRequest(raw);
      if (!req) return { refuse: BAD_REQUEST };
      const found = await lookup(req);
      if ('refuse' in found) return found;
      const { rec, ctx } = found;
      if (rec.kind === 'builtin') return { refuse: 'встроенный пункт исполняет дерево' };
      return rec.kind === 'console' ? runConsole(req, rec, ctx) : runAgent(rec, ctx);
    },

    async firstMessage(start: unknown): Promise<string> {
      const req = validateRunRequest(start);
      if (!req || req.place !== 'tree' || req.sessionId !== undefined) throw new Error(BAD_REQUEST);
      const found = await lookup(req);
      if ('refuse' in found) throw new Error(found.refuse);
      const { rec } = found;
      if (rec.kind !== 'agent') throw new Error('новую сессию открывает только текст агенту');
      if (!sendsWithEnter(rec)) throw new Error(NO_ENTER);
      // Сессии ещё нет: {task} и {pr} сессии ей не принадлежат.
      const { session: _none, ...ctx } = found.ctx;
      const why = await staticReason(rec, ctx, deps.ports);
      if (why) throw new Error(why);
      const values = await resolveValues(placeholdersIn(rec.text, rec.place), ctx, deps.ports, false);
      if ('refuse' in values) throw new Error(values.refuse);
      const refused = agentRefusal(rec, values.values);
      if (refused) throw new Error(refused);
      const text = agentText(rec, values.values);
      if (text.trim().startsWith('-')) throw new Error(DASH_FIRST);
      return text;
    },
  };
}
