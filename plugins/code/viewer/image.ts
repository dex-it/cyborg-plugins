import type { PluginContext } from '@cyborg-harness/contracts';
import type { ImageReply, ViewMessage } from './protocol.ts';

// Локальные картинки Markdown (FR-16002): вид просит `viewer.image`, главная часть читает файл `fs.readDataUrl` (право `fs.read` в области `workspace`, тип ядро определяет по содержимому)
// и отдаёт адрес виду кусками строки: сообщение главная часть - вид ограничено 64 КиБ, а адрес на треть длиннее файла.

/** Предел размера файла картинки: ядро позволяет до 4 МиБ, документу хватает двух. */
export const IMAGE_LIMIT = 2 * 1024 * 1024;
/** Размер куска строки в сообщении: с запасом под обёртку сообщения. */
export const IMAGE_CHUNK = 60_000;

/** Читает картинку и отдаёт куски виду; ответ - число кусков либо причина отказа (вне области, не картинка, больше предела, ядро без `readDataUrl`). Сами куски идут сообщениями `image`. */
export async function sendImage(fs: PluginContext['os']['fs'], post: (message: ViewMessage) => Promise<void>, file: string, id: string): Promise<ImageReply> {
  // Ядро старше rc.5 члена не знает: картинка показывается рамкой, как до него.
  if (typeof fs.readDataUrl !== 'function') return { error: 'ядро без fs.readDataUrl (нужно 1.0.0-rc.5)' };
  let url: string;
  try {
    url = await fs.readDataUrl(file, IMAGE_LIMIT);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const count = Math.ceil(url.length / IMAGE_CHUNK);
  for (let index = 0; index < count; index++) await post({ type: 'image', id, index, count, part: url.slice(index * IMAGE_CHUNK, (index + 1) * IMAGE_CHUNK) });
  return { chunks: count };
}
