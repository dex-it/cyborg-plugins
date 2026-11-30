import type { OsFs } from '@cyborg-harness/contracts';
import type { ReadReply } from './protocol.ts';

// Канал `fs:read` ai-cyborg (`readTextFile`, `src/main/files.ts`): текст файла с пределами. Файл больше 5 МБ и двоичный (NUL в первых 8000 символах) не показываются.
// Отличие способа: шлюз ядра отдаёт файл кусками не больше 1 МиБ (`readSlice`), поэтому плагин читает его по куску и никогда не держит в памяти больше предела.

export const MAX_VIEW_BYTES = 5 * 1024 * 1024;
const SLICE = 1024 * 1024;
const SNIFF = 8000;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Текст файла либо `{ error }`: не файл, больше предела, двоичный, не прочитан. Ошибку шлюза (вне `workspace`, нет файла) вид показывает как есть. */
export async function readTextLimited(fs: Pick<OsFs, 'stat' | 'readSlice'>, file: string): Promise<ReadReply> {
  try {
    const stat = await fs.stat(file);
    if (stat.kind !== 'file') return { error: 'Это не файл' };
    if (stat.size > MAX_VIEW_BYTES) return { error: `Файл больше ${String(MAX_VIEW_BYTES / 1024 / 1024)} МБ` };
    let text = '';
    let offset = 0;
    // Размер мог вырасти между `stat` и чтением: кусок не выходит за предел, поэтому в память больше предела не попадёт.
    while (offset < stat.size) {
      const slice = await fs.readSlice(file, offset, Math.min(SLICE, MAX_VIEW_BYTES - offset));
      if (offset === 0 && slice.text.slice(0, SNIFF).includes('\0')) return { error: 'Двоичный файл' };
      if (slice.bytes <= 0) break;
      text += slice.text;
      offset += slice.bytes;
    }
    return { content: text };
  } catch (error) {
    return { error: messageOf(error) };
  }
}
