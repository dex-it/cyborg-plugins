// Пути POSIX без `node:path` (плагину `node:*` запрещены); поведение - как у `path.join`, `resolve`, `basename`, `dirname` ai-cyborg на macOS и Linux.

export function normalize(value: string): string {
  const absolute = value.startsWith('/');
  const out: string[] = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(part);
  }
  return `${absolute ? '/' : ''}${out.join('/')}` || (absolute ? '/' : '.');
}

export const join = (...parts: string[]): string => normalize(parts.filter(Boolean).join('/'));

/** Последний абсолютный кусок перекрывает предыдущие, как у `path.resolve`. */
export function resolve(base: string, ...parts: string[]): string {
  let out = base;
  for (const part of parts) {
    if (part) out = part.startsWith('/') ? part : `${out}/${part}`;
  }
  return normalize(out);
}

export const basename = (value: string): string => value.replace(/\/+$/, '').split('/').pop() ?? '';

export function dirname(value: string): string {
  const trimmed = value.replace(/\/+$/, '');
  const cut = trimmed.lastIndexOf('/');
  return cut < 0 ? '.' : trimmed.slice(0, cut) || '/';
}

/** Путь лежит в каталоге или совпадает с ним: границей служит сегмент пути, поэтому `/repo-evil` не внутри `/repo`. */
export function isInside(child: string, root: string): boolean {
  const c = normalize(child);
  const r = normalize(root);
  return c === r || c.startsWith(r === '/' ? '/' : `${r}/`);
}
