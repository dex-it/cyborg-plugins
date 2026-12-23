// Значения подстановок действий и причины недоступности; путь строки берёт главная часть плагина сама (D-34).
// Перенос src/main/action-values.ts ai-cyborg (0406ec7): PR ветки отдаёт `cyborg.pr-lookup`, пути - POSIX (консольных команд на Windows нет).

import { BAR_PLACEHOLDERS_ALL, BUILTIN_LABELS, TREE_PLACEHOLDERS, type ActionPlace, type ActionRecord, type RowRef } from './actions.ts';
import { BAR_PLACEHOLDERS, CONTROL, PROJECT_PREFIX_REASON, startsAsCommand, unsafeValue } from './commands.ts';
import { shellQuote } from './shell-quote.ts';

export interface SessionInfo {
  id: string;
  remote: boolean;
  exited: boolean;
  cwd: string | null;
  task: string | null;
  mr: string | null;
}

export interface ValueCtx {
  place: ActionPlace;
  row?: RowRef;
  /** Корни дерева, где показана строка. */
  roots: string[];
  /** Нет сессии - дерево проекта без сессии. */
  session?: SessionInfo;
}

export interface ValuePorts {
  /** Ветка git корня (у удалённой сессии - на хосте). */
  branch(root: string, sessionId?: string): Promise<string | null>;
  /** Открытый PR/MR ветки репозитория; не найден - причина. */
  pr(repo: string, branch: string): Promise<{ url: string } | { reason: string }>;
  /** Путь вне корня строки всё же разрешён (корень-ссылка, цель п.7.8): сверку по физическим путям делает ядро. */
  allows(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  /** Физический путь: корень-ссылка сверяется с корнем дерева (цель п.7.8); нет порта или сбой - совпадения нет. */
  realpath?(path: string): Promise<string>;
}

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p);
export const joinPath = (root: string, rel: string): string => {
  const out: string[] = [];
  for (const part of `${root}/${rel}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
};
export const dirName = (p: string): string => trimSlash(p).slice(0, Math.max(1, trimSlash(p).lastIndexOf('/')));
export const baseName = (p: string): string => trimSlash(p).slice(trimSlash(p).lastIndexOf('/') + 1);
export const isInside = (target: string, root: string): boolean => target === trimSlash(root) || target.startsWith(`${root.replace(/\/+$/, '')}/`);

/** Подстановки, которые сами берут путь строки: в тексте агенту они идут в кавычках по FR-3003. */
const PATH_VALUES: ReadonlySet<string> = new Set(['path', 'rel', 'dir', 'name', 'root']);
const PLACEHOLDER = /\{(path|rel|dir|name|root|branch|pr|task)\}/g;
const CONTROL_REASON = 'в пути управляющий знак';
const OUTSIDE_REASON = 'путь вне корней проекта';
const NO_BRANCH = 'нет значения {branch}: нет ветки git';

const placeholderNames = (found: Iterable<string | RegExpMatchArray>, place: ActionPlace): string[] => {
  const allowed: readonly string[] = place === 'tree' ? TREE_PLACEHOLDERS : BAR_PLACEHOLDERS_ALL;
  const list = [...found].map((f) => (typeof f === 'string' ? f : (f[1] as string)));
  return [...new Set(list)].filter((name) => allowed.includes(name));
};

/** Подстановки записи, которые она может раскрыть на месте. Полоса раскрывает только свои; прочие {...} остаются текстом (D-32). */
export function placeholdersIn(text: string, place: ActionPlace): string[] {
  return placeholderNames(text.matchAll(PLACEHOLDER), place);
}

/** Значения путей строки: {dir} у каталога - сам каталог, у корня - сам корень (ответ оператора, цель п.6.5). */
export function treeValues(row: RowRef): { path: string; rel: string; dir: string; name: string; root: string } {
  const isRoot = row.kind === 'root';
  const abs = isRoot ? row.root : joinPath(row.root, row.rel);
  return { path: abs, rel: isRoot ? '.' : row.rel, dir: row.kind === 'file' ? dirName(abs) : abs, name: baseName(abs), root: row.root };
}

/** Ближайший к cwd каталог с .git: так дерево сессии строит свой корень (git rev-parse --show-toplevel от cwd). */
async function gitTop(cwd: string, ports: ValuePorts): Promise<string | null> {
  for (let dir = trimSlash(cwd); ; dir = dirName(dir)) {
    if (await ports.exists(joinPath(dir, '.git'))) return dir;
    if (dirName(dir) === dir) return null;
  }
}

async function knownRoot(root: string, roots: string[], remote: boolean, ports: ValuePorts, cwd?: string | null): Promise<boolean> {
  if (roots.includes(root)) return true;
  if (remote) return false;
  const top = cwd ? await gitTop(cwd, ports) : null;
  if (top === root) return true;
  const real = async (p: string): Promise<string | null> => (ports.realpath ? ports.realpath(p).catch(() => null) : null);
  const target = await real(root);
  if (target === null) return false;
  for (const known of top ? [...roots, top] : roots) if ((await real(known)) === target) return true;
  return false;
}

/** Корень строки - корень дерева, известный главной части (NFR-22002), а не любой каталог внутри; allows - только для пути внутри корня (п.7.8). */
export async function checkRowPath(row: RowRef, roots: string[], remote: boolean, ports: ValuePorts, cwd?: string | null): Promise<string | null> {
  const { path: abs } = treeValues(row);
  if (CONTROL.test(row.rel) || CONTROL.test(row.root)) return CONTROL_REASON;
  if (!(await knownRoot(row.root, roots, remote, ports, cwd))) return OUTSIDE_REASON;
  if (isInside(abs, row.root)) return null;
  return !remote && (await ports.allows(abs)) ? null : OUTSIDE_REASON;
}

/** Корень, по которому ищется PR: корень строки, у полосы - самый глубокий корень, в котором лежит cwd сессии. */
function repoOf(ctx: ValueCtx): string | null {
  if (ctx.row) return ctx.row.root;
  const cwd = ctx.session?.cwd;
  if (!cwd) return null;
  const owners = ctx.roots.filter((root) => isInside(cwd, root)).sort((a, b) => b.length - a.length);
  return owners[0] ?? cwd;
}

async function branchOf(ctx: ValueCtx, ports: ValuePorts): Promise<string | null> {
  if (ctx.row) return ports.branch(ctx.row.root, ctx.session?.id);
  if (ctx.session?.cwd) return ports.branch(ctx.session.cwd, ctx.session.id);
  return null;
}

type PrResult = { pr: string } | { refuse: string };

/** {pr}: PR сессии, из которого она начата, иначе открытый PR ветки корня строки (цель п.3.2); сбой и срок - отказ (D-64). */
async function prValue(ctx: ValueCtx, ports: ValuePorts): Promise<PrResult> {
  if (ctx.session?.mr) return { pr: ctx.session.mr };
  if (ctx.session?.remote) return { refuse: 'нет значения {pr}: PR удалённой сессии Cyborg не ищет' };
  const branch = await branchOf(ctx, ports);
  if (!branch) return { refuse: 'нет значения {pr}: нет ветки git' };
  const repo = repoOf(ctx);
  if (repo === null) return { refuse: 'нет значения {pr}: нет корня репозитория' };
  let found: { url: string } | { reason: string };
  try {
    found = await ports.pr(repo, branch);
  } catch (error) {
    return { refuse: `нет значения {pr}: не удалось получить PR/MR: ${error instanceof Error ? error.message : String(error)}` };
  }
  return 'reason' in found ? { refuse: `нет значения {pr}: ${found.reason}` } : { pr: found.url };
}

export type ResolvedValues = { values: Record<string, string> } | { refuse: string };

/** Значения подстановок записи. Отказ называет подстановку и причину (FR-22008) и ничего не отправляет. offline - {pr} не запрашивается (D-64, FR-22014): в значениях его нет, отказа тоже нет; его получает второй вызов с offline false. Корень строки этой функцией не судится: проверку пути делает checkRowPath, её вызывает запуск первым шагом. */
export async function resolveValues(names: readonly string[], ctx: ValueCtx, ports: ValuePorts, offline: boolean): Promise<ResolvedValues> {
  const values: Record<string, string> = {};
  const tree = ctx.row ? treeValues(ctx.row) : null;
  for (const name of placeholderNames(names, ctx.place)) {
    if (name === 'pr') {
      if (offline) continue;
      const pr = await prValue(ctx, ports);
      if ('refuse' in pr) return pr;
      values.pr = pr.pr;
    } else if (name === 'branch') {
      const branch = await branchOf(ctx, ports);
      if (!branch) return { refuse: NO_BRANCH };
      values.branch = branch;
    } else if (name === 'task') {
      if (!ctx.session?.task) return { refuse: 'нет значения {task}: сессия начата не из задачи' };
      values.task = ctx.session.task;
    } else {
      if (!tree) return { refuse: `нет значения {${name}}` };
      values[name] = tree[name as 'path' | 'rel' | 'dir' | 'name' | 'root'];
    }
  }
  if (Object.values(values).some((v) => CONTROL.test(v))) return { refuse: CONTROL_REASON };
  return { values };
}

/** Текст агенту: пути в shellQuote (FR-3003), прочее как есть; один проход, подставленное не разбирается. */
export function agentText(rec: ActionRecord, values: Record<string, string>): string {
  return rec.text.replace(PLACEHOLDER, (all: string, name: string) => {
    const value = values[name];
    if (value === undefined) return all;
    return PATH_VALUES.has(name) ? shellQuote(value) : value;
  });
}

/** Почему текст записи вида agent с этими значениями агенту не отдаётся: {branch}, {pr} или {task} с посторонними знаками (как у полосы); текст файла проекта, начинающийся с «!» или «#». */
export function agentRefusal(rec: ActionRecord, values: Record<string, string>): string | null {
  for (const name of BAR_PLACEHOLDERS) {
    const value = values[name];
    const unsafe = value === undefined ? null : unsafeValue(name, value);
    if (unsafe) return unsafe;
  }
  // Судится и шаблон, и итог подстановки: текст может начинаться с подставленного значения.
  if (rec.projectText && (startsAsCommand(rec.text) || startsAsCommand(agentText(rec, values)))) return PROJECT_PREFIX_REASON;
  return null;
}

/** Текст уходит без Enter, если он без Enter или начинается с «/» либо «#» (FR-22019). */
export const sendsWithEnter = (rec: ActionRecord): boolean => rec.submit && !/^[/#]/.test(rec.text);

function sessionReason(ctx: ValueCtx, rec: ActionRecord): string | null {
  const s = ctx.session;
  if (rec.kind === 'builtin') {
    if (!s) return 'нет открытой сессии';
    return s.exited ? 'сессия завершена' : null;
  }
  if (s?.exited) return 'сессия завершена';
  if (s) return null;
  if (ctx.place === 'bar') return 'нет открытой сессии';
  return sendsWithEnter(rec) ? null : 'вставка без Enter: нужна открытая сессия';
}

/** Причина недоступности пункта без сети (меню и запуск, D-26): удалённая сессия, сессия, файл на диске, значения подстановок кроме {pr} (D-64). Пустой результат - пункт доступен. */
export async function staticReason(rec: ActionRecord, ctx: ValueCtx, ports: ValuePorts): Promise<string | null> {
  const remote = ctx.session?.remote === true;
  if (rec.kind === 'console' && remote) return 'в удалённой сессии консольных команд нет';
  if (rec.kind === 'builtin') {
    if (rec.label === BUILTIN_LABELS.open || rec.label === BUILTIN_LABELS.run || rec.label === BUILTIN_LABELS.trash) {
      if (remote) return 'в удалённой сессии недоступно';
      if (ctx.row && !(await ports.exists(treeValues(ctx.row).path))) return 'файла нет на диске';
      return null;
    }
    return rec.label === BUILTIN_LABELS.paste ? sessionReason(ctx, rec) : null;
  }
  if (rec.kind === 'agent') {
    const why = sessionReason(ctx, rec);
    if (why) return why;
  }
  const resolved = await resolveValues(placeholdersIn(rec.text, ctx.place), ctx, ports, true);
  if ('refuse' in resolved) return resolved.refuse;
  return rec.kind === 'agent' ? agentRefusal(rec, resolved.values) : null;
}
