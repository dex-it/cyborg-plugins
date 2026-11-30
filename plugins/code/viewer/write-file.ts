import type { OsFs } from '@cyborg-harness/contracts';
import { isMarkdown } from './md-links.ts';
import type { WriteReply } from './protocol.ts';
import { MAX_VIEW_BYTES, readTextLimited } from './read.ts';

// Канал `fs:write` ai-cyborg (`createPathHandlers.write` и `writeTextFile`): правка Markdown из просмотра. Перезаписывается только существующий `.md` или `.markdown`,
// физический путь которого (ссылка раскрыта) тоже Markdown и лежит вне `.git`. Границу областей держит шлюз ядра: право `fs.write` называет только `workspace` без `workspace.git`,
// поэтому запись вне репозиториев проектов и в `.git` шлюз отклоняет сам, а проверки плагина - второй рубеж и понятный текст отказа.

const NOT_FOUND = 'Файл не найден';
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Разобранный запрос записи; форма проверяется до любого обращения к диску. */
export interface WriteRequest {
  readonly file: string;
  readonly content: string;
  /** Содержимое диска, от которого шла правка. */
  readonly base: string;
  /** Перезаписать вопреки расхождению диска с `base`. */
  readonly force: boolean;
}

/** Форма запроса: `{ file, content, base, force? }`; иная - исключение «Некорректная запись файла» (как `fs:write`). */
export function parseWrite(request: unknown): WriteRequest {
  const { file, content, base, force } = isRecord(request) ? request : ({} as Record<string, unknown>);
  if (typeof file !== 'string' || typeof content !== 'string' || typeof base !== 'string' || (force !== undefined && typeof force !== 'boolean')) throw new Error('Некорректная запись файла');
  return { file, content, base, force: force === true };
}

/**
 * Физический путь файла, который можно перезаписать: существующий обычный файл, Markdown и по названному пути, и по цели ссылки, не в `.git`.
 * Отказ - исключение с причиной: путь вне областей шлюза (`PermissionDenied`), не Markdown, `.git`, нет файла.
 */
export async function writablePath(fs: Pick<OsFs, 'realpath' | 'stat'>, file: string): Promise<string> {
  if (!isMarkdown(file)) throw new Error('Править можно только Markdown');
  let real: string;
  try {
    real = await fs.realpath(file);
  } catch (error) {
    // Нет файла - «Файл не найден» и ничего не создаётся; отказ шлюза (вне области, ссылка наружу) уходит как есть.
    if (isNotFound(error)) throw new Error(NOT_FOUND);
    throw error;
  }
  if (!isMarkdown(real)) throw new Error('Править можно только Markdown');
  if (real.split('/').includes('.git')) throw new Error('В каталог .git писать нельзя');
  const stat = await fs.stat(real);
  if (stat.kind !== 'file') throw new Error('Это не файл');
  return real;
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && (error.code === 'NotFound' || error.name === 'NotFound');
}

/** Перезапись существующего файла правкой; диск разошёлся с `base` - `{ conflict }` без записи, если не `force`; правка больше предела - `{ error }`. */
export async function writeMarkdown(fs: Pick<OsFs, 'realpath' | 'stat' | 'readSlice' | 'writeText'>, request: unknown): Promise<WriteReply> {
  const { file, content, base, force } = parseWrite(request);
  const real = await writablePath(fs, file);
  if (new TextEncoder().encode(content).length > MAX_VIEW_BYTES) return { error: `Правка больше ${String(MAX_VIEW_BYTES / 1024 / 1024)} МБ` };
  const current = await readTextLimited(fs, real);
  if (current.content === undefined) return { error: current.error ?? 'Файл не прочитан' };
  if (!force && current.content !== base) return { conflict: true };
  try {
    await fs.writeText(real, content);
    return { saved: true };
  } catch (error) {
    return { error: messageOf(error) };
  }
}
