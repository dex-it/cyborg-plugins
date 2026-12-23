import type { HistoryEntry, OsFs } from '@cyborg-harness/contracts';

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Журнал длинной сессии - мегабайты: заголовок и первый запрос ищутся только у краёв файла.
const EDGE_BYTES = 64 * 1024;
const LIMIT = 50;
const TITLE_MAX = 120;
// Потребитель обрезает запрос сам: сюда идёт столько же, сколько в событие `prompt`.
const PROMPT_BYTES = 2000;
// Сессия, ушедшая в worktree (`EnterWorktree`: <repo>/.claude/worktrees/<имя>), пишет журнал в каталог проекта worktree: его имя -
// projectDirName пути worktree, то есть каталог репозитория плюс `--claude-worktrees-<имя>`. Так изолируется каждая параллельная
// сессия, и без этих каталогов история не видела бы именно такие сессии. Возобновляет их `claude --resume <id>` из каталога
// репозитория: Claude Code сам находит журнал worktree и возвращает сессию в него (FR-5008).
const WORKTREE_INFIX = '--claude-worktrees-';

/** Имя каталога журналов проекта в `~/.claude/projects`: всё, кроме букв и цифр, - «-». */
export const projectDirName = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** Идентификатор журнала Claude Code: только UUID, поэтому в путь не попадут ни `..`, ни разделители. */
export const isSessionId = (value: unknown): value is string => typeof value === 'string' && SESSION_UUID.test(value);

const oneLine = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
};

function promptText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const text = (content as ({ type?: unknown; text?: unknown } | null)[]).find((c) => c?.type === 'text');
  return typeof text?.text === 'string' ? text.text : '';
}

export interface JournalFacts {
  /** Сессия запущена человеком в терминале, а не `claude -p` / SDK. */
  interactive: boolean;
  /** Последний custom-title, иначе последний ai-title, иначе первый набранный запрос. */
  title: string;
  /** Последний custom-title, иначе последний ai-title; пусто, пока Claude Code не назвал разговор. */
  named: string;
  firstPrompt: string;
}

export function journalFacts(head: string, tail: string): JournalFacts {
  let entrypoint: string | undefined;
  let custom = '';
  let ai = '';
  let firstPrompt = '';
  for (const [chunk, isHead] of [
    [head, true],
    [tail, false],
  ] as const) {
    for (const line of chunk.split('\n')) {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (isHead && entrypoint === undefined && typeof record.entrypoint === 'string') entrypoint = record.entrypoint;
      if (record.type === 'custom-title' && typeof record.customTitle === 'string') custom = record.customTitle;
      if (record.type === 'ai-title' && typeof record.aiTitle === 'string') ai = record.aiTitle;
      if (isHead && !firstPrompt && record.type === 'user' && !record.isMeta) {
        const text = promptText((record.message as { content?: unknown } | undefined)?.content).trim();
        // `<local-command-caveat>` и прочая служебная разметка - не набранный человеком текст.
        if (text && !text.startsWith('<')) firstPrompt = text;
      }
    }
  }
  return { interactive: entrypoint === 'cli', title: oneLine(custom || ai || firstPrompt), named: oneLine(custom || ai), firstPrompt };
}

/** Каталоги журналов репозитория в `root`: собственный и его worktree. Имена берутся из листинга `root`, а не из ввода. */
async function journalDirs(fs: OsFs, root: string, cwd: string): Promise<string[]> {
  const own = projectDirName(cwd);
  const entries = await fs.list(root).catch(() => []);
  return entries.filter((e) => e.kind === 'dir' && (e.name === own || e.name.startsWith(own + WORKTREE_INFIX))).map((e) => e.name);
}

/** Интерактивные сессии каталога и его worktree, свежие первыми; журнал без заголовка не показывается. Сессии из `keep` (избранные) идут сверх лимита. */
export async function listHistory(fs: OsFs, root: string, cwd: string, limit = LIMIT, keep: ReadonlySet<string> = new Set()): Promise<HistoryEntry[]> {
  const candidates: { id: string; file: string; size: number; updated: number }[] = [];
  for (const dir of await journalDirs(fs, root, cwd)) {
    for (const entry of await fs.list(`${root}/${dir}`).catch(() => [])) {
      const id = entry.name.replace(/\.jsonl$/, '');
      if (entry.kind !== 'file' || id === entry.name || !isSessionId(id)) continue;
      const file = `${root}/${dir}/${entry.name}`;
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && stat.size > 0) candidates.push({ id, file, size: stat.size, updated: stat.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.updated - a.updated);
  const entries: HistoryEntry[] = [];
  let recent = 0;
  let kept = candidates.filter((c) => keep.has(c.id)).length;
  for (const c of candidates) {
    const favorite = keep.has(c.id);
    if (favorite) kept--;
    else if (recent >= limit) {
      if (!kept) break;
      continue;
    }
    try {
      const head = await fs.readSlice(c.file, 0, EDGE_BYTES);
      const tail = c.size > EDGE_BYTES ? await fs.readSlice(c.file, c.size - EDGE_BYTES, EDGE_BYTES) : { text: '' };
      const facts = journalFacts(head.text, tail.text);
      if (!facts.interactive || !facts.title) continue;
      entries.push({ id: c.id, cwd, title: facts.title, updated: c.updated });
      if (!favorite) recent++;
    } catch {
      continue;
    }
  }
  return entries;
}

/** Только названные сессии каталога, сколько бы свежих их ни обогнало (команда `history.named`). */
export function namedHistory(fs: OsFs, root: string, cwd: unknown, ids: unknown): Promise<HistoryEntry[]> {
  if (typeof cwd !== 'string' || cwd === '' || !Array.isArray(ids)) return Promise.resolve([]);
  return listHistory(fs, root, cwd, 0, new Set(ids.filter(isSessionId)));
}

/** Каталог журналов, где лежит `<id>.jsonl` сессии каталога `cwd`: сам каталог либо его worktree. */
async function journalDirOf(fs: OsFs, root: string, cwd: string, id: string): Promise<string | undefined> {
  if (!isSessionId(id)) return undefined;
  for (const dir of await journalDirs(fs, root, cwd)) {
    const stat = await fs.stat(`${root}/${dir}/${id}.jsonl`).catch(() => undefined);
    if (stat?.kind === 'file') return dir;
  }
  return undefined;
}

/** Последний `cwd` записей куска журнала; обрезанные и чужие строки пропускаются. */
function lastCwd(chunk: string): string | undefined {
  let cwd: string | undefined;
  for (const line of chunk.split('\n')) {
    try {
      const record = JSON.parse(line) as { cwd?: unknown } | null;
      if (typeof record?.cwd === 'string' && record.cwd) cwd = record.cwd;
    } catch {
      continue;
    }
  }
  return cwd;
}

/**
 * Каталог, в который `--resume` вернёт сессию: последний `cwd` из хвоста её журнала, если это существующий каталог внутри `repo`.
 * `SessionStart` продолженной сессии несёт каталог запуска, поэтому без журнала worktree виден только после первого запроса.
 * Читать до запуска: продолженная сессия дописывает в журнал записи с каталогом запуска.
 */
export async function resumeCwd(fs: OsFs, root: string, repo: string, id: string): Promise<string | undefined> {
  const dir = await journalDirOf(fs, root, repo, id);
  if (dir === undefined) return undefined;
  try {
    const file = `${root}/${dir}/${id}.jsonl`;
    const { size } = await fs.stat(file);
    const cwd = lastCwd((await fs.readSlice(file, Math.max(0, size - EDGE_BYTES), EDGE_BYTES)).text);
    // `..` прошло бы сверку по началу пути и увело бы дерево из репозитория.
    if (!cwd || !(cwd === repo || cwd.startsWith(`${repo}/`)) || cwd.split('/').includes('..')) return undefined;
    // Нет каталога или он вне областей чтения (репозиторий не из проектов) - остаётся каталог запуска.
    return (await fs.stat(cwd)).kind === 'dir' ? cwd : undefined;
  } catch {
    return undefined;
  }
}

/** Название разговора (custom-title или ai-title) и первый набранный запрос одной сессии (команда `history.facts`, `list_sessions` плагина `sessions`). */
export async function sessionFacts(fs: OsFs, root: string, cwd: unknown, id: unknown): Promise<{ title?: string; task?: string } | null> {
  if (typeof cwd !== 'string' || cwd === '' || !isSessionId(id)) return null;
  const dir = await journalDirOf(fs, root, cwd, id);
  if (dir === undefined) return null;
  const file = `${root}/${dir}/${id}.jsonl`;
  const { size } = await fs.stat(file);
  const head = await fs.readSlice(file, 0, EDGE_BYTES);
  const tail = size > EDGE_BYTES ? await fs.readSlice(file, size - EDGE_BYTES, EDGE_BYTES) : { text: '' };
  const { named, firstPrompt } = journalFacts(head.text, tail.text);
  return { ...(named && { title: named }), ...(firstPrompt && { task: firstPrompt.slice(0, PROMPT_BYTES) }) };
}

export async function historyExists(fs: OsFs, root: string, cwd: string, id: string): Promise<boolean> {
  return (await journalDirOf(fs, root, cwd, id)) !== undefined;
}

export const NOT_FOUND = 'Журнал сессии не найден';
export const BAD_DELETE = 'Некорректное удаление сессии';

/**
 * Журнал сессии и её каталог (вывод инструментов, субагенты) удаляются; продолжить её после этого нельзя.
 * Пишет только по двум путям `<root>/<каталог журналов каталога cwd>/<id>` и `.../<id>.jsonl`: id - UUID, каталог - из листинга `root`.
 */
export async function deleteHistory(fs: OsFs, root: string, cwd: string, id: string): Promise<void> {
  const dir = await journalDirOf(fs, root, cwd, id);
  if (dir === undefined) throw new Error(NOT_FOUND);
  await fs.remove(`${root}/${dir}/${id}`);
  await fs.remove(`${root}/${dir}/${id}.jsonl`);
}

export interface DeleteResult {
  readonly deleted: readonly string[];
  /** Сбой одной сессии остальные не останавливает: неудавшиеся перечисляются с причиной. */
  readonly failed: readonly { readonly id: string; readonly reason: string }[];
}

/** Удаление нескольких сессий разом (FR-8005): по одной, с теми же проверками, что у одной. */
export async function deleteSessions(fs: OsFs, root: string, cwd: unknown, ids: unknown): Promise<DeleteResult> {
  if (typeof cwd !== 'string' || cwd === '' || !Array.isArray(ids)) throw new Error(BAD_DELETE);
  const deleted: string[] = [];
  const failed: { id: string; reason: string }[] = [];
  for (const id of ids as unknown[]) {
    if (!isSessionId(id)) {
      failed.push({ id: String(id), reason: BAD_DELETE });
      continue;
    }
    try {
      await deleteHistory(fs, root, cwd, id);
      deleted.push(id);
    } catch (error) {
      failed.push({ id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { deleted, failed };
}
