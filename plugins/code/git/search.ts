import type { ProcessResult } from '@cyborg-harness/contracts';
import type { GitChangedLine, GitChanges, GitGrepHit, GitGrepReply, GitGrepRequest } from '@cyborg-plugins/contracts';
import { DIFF_ARGS, GREP_PLAIN_ARGS, GREP_REPO_ARGS, UNTRACKED_ARGS } from './args.ts';
import { filterOverrides, type FilterHost } from './filters.ts';
import { gitRoot, type Run } from './queries.ts';
import { partialCloneKey, partialCloneRefusal } from './risk.ts';

// Поиск по содержимому и по изменениям (`src/main/git-search.ts` ai-cyborg): только читающие команды git, пределы по времени, объёму и числу результатов.
// Сравнение запроса со строкой изменений и подсветка - дело `search`: здесь только то, что требует права `process` на git.

/** Срок одной команды поиска (как у ai-cyborg). */
export const SEARCH_TIMEOUT_MS = 15_000;
/** Вывод больше этого обрывается, а совпадения из прочитанного отдаются: слабый запрос в большом репозитории не должен раздувать память. */
export const SEARCH_MAX_OUTPUT = 16 * 1024 * 1024;
/** Показываемое число совпадений поиска по содержимому. */
export const MAX_HITS = 500;
/** Строка результата и строка изменений обрезаются до этой длины. */
export const MAX_LINE = 1_000;
/** Новых файлов, которые поиск по изменениям читает целиком. */
export const MAX_UNTRACKED_FILES = 300;
/** Предел подстроки (аргумент git); выражение ограничено строже. */
export const MAX_QUERY_LENGTH = 500;
export const MAX_PATTERN_LENGTH = 200;

/** Запрос годен для аргумента git: непустой, в пределе, без перевода строки (git читает его как несколько шаблонов) и NUL; иначе - причина. */
export function requestProblem(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) return 'запрос не объект';
  const { query, regex, caseSensitive, wholeWord } = request as Record<string, unknown>;
  if (typeof query !== 'string' || typeof regex !== 'boolean' || typeof caseSensitive !== 'boolean' || typeof wholeWord !== 'boolean') return 'форма запроса';
  if (!query.trim()) return 'запрос пуст';
  if (/[\0\r\n]/.test(query)) return 'в запросе недопустим перевод строки';
  if (query.length > (regex ? MAX_PATTERN_LENGTH : MAX_QUERY_LENGTH)) return 'запрос длиннее предела';
  return null;
}

/** Причина отказа git одной строкой для окна поиска. */
function problemOf(result: ProcessResult, regex: boolean): string {
  if (result.code === null) return `Поиск не уложился в ${SEARCH_TIMEOUT_MS / 1000} с`;
  const text = result.stderr;
  if (/Perl-compatible|USE_LIBPCRE|PCRE/i.test(text) && /not compiled|cannot use|does not support|support/i.test(text)) {
    return 'Регулярные выражения недоступны: этот git собран без PCRE';
  }
  const line = text.split('\n').find((l) => l.trim()) ?? '';
  const reason = line.replace(/^(fatal|error): /, '').replace(/^command line, '[^']*': /, '').trim();
  return regex ? `Выражение не разобрано: ${reason || 'ошибка git'}` : reason || 'git не выполнил поиск';
}

/** `путь\0номер\0текст\n`, как отдаёт `git grep -n --null`; недочитанная последняя строка при обрыве вывода отбрасывается. */
export function parseGrep(out: string, truncated: boolean): GitGrepHit[] {
  const lines = out.split('\n');
  if (truncated) lines.pop();
  const hits: GitGrepHit[] = [];
  for (const entry of lines) {
    const first = entry.indexOf('\0');
    const second = first < 0 ? -1 : entry.indexOf('\0', first + 1);
    if (second < 0) continue;
    const line = Number(entry.slice(first + 1, second));
    if (Number.isInteger(line) && line > 0) hits.push({ rel: entry.slice(0, first), line, text: entry.slice(second + 1) });
  }
  return hits;
}

const empty = (extra: Partial<GitGrepReply> = {}): GitGrepReply => ({ hits: [], truncated: false, ...extra });

/** Почему поиск в репозитории не запускается: partial clone или конфиг не проверить; `null` - запускать можно. */
async function readProblem(run: Run, root: string): Promise<string | null> {
  try {
    const key = await partialCloneKey(run, root);
    return key === null ? null : partialCloneRefusal(key);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Поиск по содержимому файлов корня: отслеживаемые и новые без игнорируемых, вне git - каталог целиком. */
export async function gitGrep(run: Run, root: string, request: GitGrepRequest, signal: AbortSignal | undefined): Promise<GitGrepReply> {
  const inGit = (await gitRoot(run, root)) !== null;
  const refusal = inGit ? await readProblem(run, root) : null;
  if (refusal !== null) return empty({ error: refusal });
  const args = [
    ...(inGit ? GREP_REPO_ARGS : GREP_PLAIN_ARGS),
    ...(request.caseSensitive ? [] : ['-i']),
    ...(request.wholeWord ? ['-w'] : []),
    request.regex ? '-P' : '-F',
    // Запрос приклеен к `-e`: ни он, ни «-n» в нём не становятся флагом и не совпадают с запрещёнными флагами правила.
    `-e${request.query}`,
    '--',
    '.',
  ];
  const result = await run(args, root, { maxOutputBytes: SEARCH_MAX_OUTPUT, timeoutMs: SEARCH_TIMEOUT_MS, ...(signal && { signal }) });
  if (result.code !== 0 && result.code !== 1 && !result.truncated) return empty({ error: problemOf(result, request.regex) });
  const found = parseGrep(result.stdout, result.truncated);
  return {
    hits: found.slice(0, MAX_HITS).map((hit) => (hit.text.length > MAX_LINE ? { ...hit, text: hit.text.slice(0, MAX_LINE) } : hit)),
    truncated: found.length > MAX_HITS || result.truncated,
  };
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Строки `+` и `-` диффа без контекста (`-U0`). Номер у `+` - строка рабочего файла, у `-` - место удаления в нём.
 * Заголовок файла отличается от строки удаления тем, что идёт вне ханка: границы ханка заданы счётчиками строк в его заголовке.
 */
export function parseDiff(out: string): GitChangedLine[] {
  const lines: GitChangedLine[] = [];
  let rel: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;
  for (const row of out.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (row.startsWith('-') && oldLeft > 0) {
        oldLeft--;
        if (rel) lines.push({ rel, line: Math.max(1, newLine), sign: '-', text: row.slice(1) });
        continue;
      }
      if (row.startsWith('+') && newLeft > 0) {
        newLeft--;
        if (rel) lines.push({ rel, line: newLine, sign: '+', text: row.slice(1) });
        newLine++;
        continue;
      }
      if (row.startsWith('\\')) continue;
    }
    if (row.startsWith('diff --git ')) {
      rel = null;
    } else if (row.startsWith('--- ')) {
      const old = row.slice(4).split('\t')[0];
      if (old !== undefined && old !== '/dev/null') rel = old;
    } else if (row.startsWith('+++ ')) {
      const next = row.slice(4).split('\t')[0];
      if (next !== undefined && next !== '/dev/null') rel = next;
    } else {
      const hunk = HUNK.exec(row);
      if (hunk) {
        oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
        newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
        newLine = Number(hunk[2]);
      }
    }
  }
  return lines;
}

/** Строки `+` и `-` изменений рабочего дерева против HEAD и список новых файлов; не репозиторий и нет HEAD - причина в `error`. */
export async function gitChanges(run: Run, host: FilterHost, root: string, signal: AbortSignal | undefined): Promise<GitChanges> {
  const none = (error: string): GitChanges => ({ lines: [], untracked: [], truncated: false, error });
  if ((await gitRoot(run, root)) === null) return none('Не git-репозиторий');
  const refusal = await readProblem(run, root);
  if (refusal !== null) return none(refusal);
  // git diff, как и status, гоняет clean-фильтры из конфига репозитория: ключи перекрываются (ADR-0005), внешний diff и textconv выключены.
  let overrides: Record<string, string> | null;
  try {
    overrides = await filterOverrides(host, root);
  } catch (error) {
    return none(`Фильтры репозитория не удалось проверить: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (overrides === null) return none('Не git-репозиторий');
  // Отказ «нет HEAD» распознаётся по тексту stderr, а git переводит его по локали: C-локаль нужна, чтобы признак не зависел от неё.
  const diff = await run(DIFF_ARGS, root, { env: { ...overrides, LC_ALL: 'C' }, maxOutputBytes: SEARCH_MAX_OUTPUT, timeoutMs: SEARCH_TIMEOUT_MS, ...(signal && { signal }) });
  if (diff.code !== 0 && !diff.truncated) {
    return none(/ambiguous argument|bad revision|unknown revision/.test(diff.stderr) ? 'Нет коммита HEAD для сравнения' : problemOf(diff, false));
  }
  const listing = await run(UNTRACKED_ARGS, root, { timeoutMs: SEARCH_TIMEOUT_MS, maxOutputBytes: SEARCH_MAX_OUTPUT, ...(signal && { signal }) });
  const untracked = listing.code === 0 ? listing.stdout.split('\0').filter(Boolean).slice(0, MAX_UNTRACKED_FILES) : [];
  const text = diff.truncated ? diff.stdout.split('\n').slice(0, -1).join('\n') : diff.stdout;
  const lines = parseDiff(text).map((l) => (l.text.length > MAX_LINE ? { ...l, text: l.text.slice(0, MAX_LINE) } : l));
  return { lines, untracked, truncated: diff.truncated };
}
