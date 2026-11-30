/**
 * Путь, который плагин готов отдать шлюзу: абсолютный, без NUL, без сегментов `.` и `..`. Повторные и хвостовые `/` снимаются.
 * Остальное решает шлюз: путь вне `workspace` - `PermissionDenied`, ссылка наружу тоже.
 */
export function cleanPath(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '' || value.length > 4096 || value.includes('\0')) throw new Error(`${what}: нужен путь строкой`);
  if (!value.startsWith('/')) throw new Error(`${what}: нужен абсолютный путь`);
  const parts = value.split('/').filter((s) => s !== '');
  if (parts.some((s) => s === '.' || s === '..')) throw new Error(`${what}: путь с «.» или «..» не принимается`);
  return `/${parts.join('/')}`;
}

/** Имя файла для заголовка вкладки. */
export const baseName = (file: string): string => file.slice(file.lastIndexOf('/') + 1) || file;

/** Номер строки с единицы; нет, не число или меньше единицы - строки нет. */
export function lineOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.min(Math.trunc(value), 10_000_000) : undefined;
}
