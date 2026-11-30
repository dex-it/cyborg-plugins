import type { OsFs } from '@cyborg-harness/contracts';

// Список файлов корня для поиска по имени: `cyborg.git.files` (отслеживаемые и новые без игнорируемых) либо обход каталога вне git (`walkFiles` ai-cyborg).

/** Каталог вне git может оказаться огромным: обход останавливается, а не вешает поиск (предел ai-cyborg). */
export const MAX_WALK_FILES = 50_000;
/** Предел списка одного корня, отдаваемого виду: сверх него список обрезан и вид об этом знает. */
export const MAX_LIST_FILES = 200_000;

/** Файлы под root относительно него, без `.git`; ссылки считаются файлами, как в ai-cyborg. */
export async function walkFiles(fs: Pick<OsFs, 'list'>, root: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [''];
  while (queue.length && files.length < MAX_WALK_FILES) {
    const rel = queue.shift() as string;
    const entries = await fs.list(rel ? `${root}/${rel}` : root).catch(() => []);
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.kind === 'dir') queue.push(child);
      else files.push(child);
    }
  }
  return files;
}
