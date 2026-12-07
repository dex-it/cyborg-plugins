// Пути POSIX без `node:path` (плагину он закрыт): приложение работает на macOS и Linux.

/** Абсолютный путь без `.`, `..` и повторных `/`. */
export function normalize(value: string): string {
  const out: string[] = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

/** `to` от каталога `from`; абсолютный `to` берётся как есть. */
export const resolve = (from: string, to: string): string => normalize(to.startsWith('/') ? to : `${from}/${to}`);

/** Путь лежит в каталоге или совпадает с ним; граница - сегмент пути. */
export const inside = (child: string, dir: string): boolean => child === dir || child.startsWith(`${dir.replace(/\/+$/, '')}/`);
