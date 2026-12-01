import { firstLine, type CliResult } from './cli.ts';
import { taskKey, taskUrl, validateRef, type Source, type TaskRef, type TrackerKind, type TrackerSettings } from './refs.ts';
import type { SourceResult } from './service.ts';

// Список задач: разбор ответов gh и glab в `Task` (src/main/trackers.ts ai-cyborg: interpret, toTask, parseLabels, splitJsonValues, normalizeColor).

export interface TaskLabel {
  name: string;
  /** '#rrggbb' либо null, если трекер цвета не дал или он неверный. */
  color: string | null;
}

export interface Task extends TaskRef {
  key: string;
  title: string;
  state: 'open' | 'closed';
  workflow: string[];
  labels: TaskLabel[];
  author: string;
  assignees: string[];
  url: string;
  createdAt: string;
  updatedAt: string;
  /** Репозитории проекта, чей remote указывает на трекер задачи. */
  repos: string[];
}

export interface TasksResult {
  tasks: Task[];
  sources: SourceResult[];
  tracked: Task[];
  enabled: TrackerSettings;
  error?: string;
  /** Номер выборки для tasks.details; выдаёт главная часть. */
  selection?: number;
  /** Запрос вытеснен новым или отменён: ответ устарел, вид его не рисует. */
  cancelled?: true;
}

export const MAX_TRACKED = 200;

// Только чтение: ни -X, ни полей запроса (они переключают gh и glab на POST).
const GH_FIELDS =
  '{number,title,state,html_url,created_at,updated_at,user:.user.login,assignees:[.assignees[]?.login],labels:[.labels[]? | if type=="object" then {name,color} else {name:.,color:null} end]}';
export const GH_JQ = `.[] | select(.pull_request == null) | ${GH_FIELDS}`;
export const GH_JQ_ONE = GH_FIELDS;

/** Цвет метки трекера в '#rrggbb' нижним регистром; не цвет - null. */
export function normalizeColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw.trim());
  if (!m) return null;
  const digits = m[1] ?? '';
  const hex = digits.length === 3 ? [...digits].map((c) => c + c).join('') : digits;
  return `#${hex.toLowerCase()}`;
}

/** Значения JSON, записанные подряд: строка на объект у gh --jq, `][` между страницами у glab --paginate. */
export function splitJsonValues(text: string): unknown[] {
  const values: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth < 0) throw new Error('лишняя закрывающая скобка');
      if (depth === 0) values.push(JSON.parse(text.slice(start, i + 1)));
    }
  }
  if (depth !== 0 || inString) throw new Error('обрезанный JSON');
  return values;
}

export type Fetched = { values: unknown[] } | { error?: string; note?: string };

const cliName = (kind: TrackerKind): 'gh' | 'glab' => (kind === 'github' ? 'gh' : 'glab');

/** goneNote: пометка для HTTP 410; null - 410 такой же отказ, как прочие. */
export function interpret(kind: TrackerKind, res: CliResult, goneNote: string | null = 'задачи в репозитории отключены'): Fetched {
  const cli = cliName(kind);
  if (res.missing) return { error: `${cli} не установлен` };
  if (res.failure === 'cancelled') return { error: 'запрос отменён' };
  if (res.failure === 'timeout') return { error: 'трекер не ответил за 120 с' };
  if (res.failure === 'overflow') return { error: 'ответ больше 64 МБ' };
  if (kind === 'github' && res.code === 4) return { error: 'gh не залогинен' };
  // glab api выходит с кодом 0 и при HTTP-ошибке: отказ виден по stderr.
  const http = /HTTP (\d{3})/.exec(res.stderr);
  const httpStatus = http ? Number(http[1]) : 0;
  if (httpStatus === 410 && goneNote !== null) return { note: goneNote };
  if (res.code !== 0 || httpStatus >= 400) return { error: firstLine(res.stderr) || `${cli} завершился с кодом ${res.code}` };
  let parsed: unknown[];
  try {
    parsed = splitJsonValues(res.stdout);
  } catch {
    return { error: 'ответ трекера не разобран' };
  }
  const first = parsed[0];
  if (kind === 'gitlab' && typeof first === 'object' && first !== null && !Array.isArray(first)) {
    const { message, iid } = first as { message?: unknown; iid?: unknown };
    if (message !== undefined && iid === undefined) return { error: firstLine(String(message)) };
  }
  return { values: parsed.flat() };
}

/** Метка - строка либо объект с name и color; повтор имени и прочее отбрасываются. */
function parseLabels(raw: unknown): TaskLabel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: TaskLabel[] = [];
  for (const item of raw) {
    let label: TaskLabel | null = null;
    if (typeof item === 'string') label = { name: item, color: null };
    else if (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string') {
      label = { name: (item as { name: string }).name, color: normalizeColor((item as { color?: unknown }).color) };
    }
    if (!label || !label.name || seen.has(label.name)) continue;
    seen.add(label.name);
    out.push(label);
  }
  return out;
}

const login = (v: unknown): string => {
  if (typeof v === 'string') return v;
  const name = typeof v === 'object' && v !== null ? (v as { username?: unknown }).username : undefined;
  return typeof name === 'string' ? name : '';
};

export function toTask(source: Source, raw: unknown): Task | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const number = source.kind === 'github' ? r.number : r.iid;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return null;
  const ref: TaskRef = { kind: source.kind, host: source.host, path: source.path, number };
  const labels = parseLabels(r.labels);
  return {
    ...ref,
    key: taskKey(ref),
    title: typeof r.title === 'string' ? r.title : '',
    state: typeof r.state === 'string' && r.state.startsWith('open') ? 'open' : 'closed',
    workflow: source.kind === 'gitlab' ? labels.map((l) => l.name).filter((l) => l.startsWith('workflow::')) : [],
    labels,
    author: login(r.user ?? r.author),
    assignees: Array.isArray(r.assignees) ? r.assignees.map(login).filter((a) => a) : [],
    url: taskUrl(ref),
    createdAt: typeof r.created_at === 'string' ? r.created_at : '',
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : '',
    repos: source.repos,
  };
}

export const enc = encodeURIComponent;

export interface ListArgs {
  projectId: string;
  assignedToMe: boolean;
  tracked: TaskRef[];
  /** «Обновить»: перед выборкой вход проверяется заново. */
  recheck: boolean;
}

export function validateListArgs(projectId: unknown, assignedToMe: unknown, tracked: unknown, recheck: unknown): ListArgs | null {
  if (typeof projectId !== 'string' || typeof assignedToMe !== 'boolean' || typeof recheck !== 'boolean') return null;
  if (!Array.isArray(tracked) || tracked.length > MAX_TRACKED) return null;
  const refs: TaskRef[] = [];
  for (const item of tracked) {
    const ref = validateRef(item);
    if (!ref) return null;
    refs.push(ref);
  }
  return { projectId, assignedToMe, tracked: refs, recheck };
}
