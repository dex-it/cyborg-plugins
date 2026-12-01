// Ссылки на задачи и источники: разбор remote, признание трекером, ключи и адреса. Перенесено из src/main/trackers.ts ai-cyborg без изменения правил (FR-1002, FR-1017, FR-1025).

export type TrackerKind = 'github' | 'gitlab';

export interface TaskRef {
  readonly kind: TrackerKind;
  readonly host: string;
  readonly path: string;
  readonly number: number;
}

/** Источники задач проекта: два флага (FR-1010). */
export interface TrackerSettings {
  readonly github: boolean;
  readonly gitlab: boolean;
}

/** Проект глазами трекеров: репозитории и включённые источники. */
export interface TrackedProject {
  readonly id: string;
  readonly name: string;
  readonly repos: readonly string[];
  readonly trackers: TrackerSettings;
}

export interface ProjectsState {
  readonly projects: readonly TrackedProject[];
}

/** Источник задач: трекер, хост, путь и репозитории проекта, чей remote на него указывает. */
export interface Source {
  readonly kind: TrackerKind;
  readonly host: string;
  readonly path: string;
  readonly repos: string[];
}

export const SEGMENT = /^[A-Za-z0-9._-]+$/;
export const HOST = /^[a-z0-9][a-z0-9.-]*$/;
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com']);

export const validSegments = (segments: readonly string[]): boolean => segments.every((s) => SEGMENT.test(s) && s !== '.' && s !== '..');

export function parseRemote(url: string): { host: string; path: string } | null {
  const text = url.trim();
  let host: string;
  let rawPath: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(text);
  if (scheme) {
    if (!['http', 'https', 'ssh', 'git'].includes((scheme[1] ?? '').toLowerCase())) return null;
    host = scheme[2] ?? '';
    rawPath = scheme[3] ?? '';
  } else {
    if (text.includes('://')) return null;
    const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(.+)$/.exec(text);
    if (!scp) return null;
    host = scp[1] ?? '';
    rawPath = scp[2] ?? '';
  }
  host = host.toLowerCase();
  if (!HOST.test(host)) return null;
  const segments = rawPath
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split('/');
  if (!validSegments(segments)) return null;
  return { host, path: segments.join('/') };
}

/** Какой трекер стоит за remote; gitlabHosts - хосты, на которые залогинен glab. */
export function classifyRemote(url: string, gitlabHosts: ReadonlySet<string>): { kind: TrackerKind; host: string; path: string } | null {
  const parsed = parseRemote(url);
  if (!parsed) return null;
  const segments = parsed.path.split('/');
  if (GITHUB_HOSTS.has(parsed.host)) return segments.length === 2 ? { kind: 'github', host: 'github.com', path: parsed.path } : null;
  if (gitlabHosts.has(parsed.host)) return segments.length >= 2 ? { kind: 'gitlab', host: parsed.host, path: parsed.path } : null;
  return null;
}

export const taskKey = (ref: TaskRef): string => `${ref.kind}:${ref.host}/${ref.path.toLowerCase()}#${ref.number}`;

export const sourceKey = (ref: Pick<TaskRef, 'kind' | 'host' | 'path'>): string => `${ref.kind}:${ref.host}/${ref.path.toLowerCase()}`;

export const taskUrl = (ref: TaskRef): string =>
  ref.kind === 'github' ? `https://github.com/${ref.path}/issues/${ref.number}` : `https://${ref.host}/${ref.path}/-/issues/${ref.number}`;

export function validateRef(value: unknown): TaskRef | null {
  if (typeof value !== 'object' || value === null) return null;
  const { kind, host, path, number } = value as Record<string, unknown>;
  if (kind !== 'github' && kind !== 'gitlab') return null;
  if (typeof host !== 'string' || host.length > 253 || !HOST.test(host)) return null;
  if (typeof path !== 'string') return null;
  const segments = path.split('/');
  if (!validSegments(segments)) return null;
  if (kind === 'github' && (host !== 'github.com' || segments.length !== 2)) return null;
  if (kind === 'gitlab' && segments.length < 2) return null;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > 2 ** 31) return null;
  return { kind, host, path, number };
}

/** Аргументы `tasks.open`: адрес строится из проверенной ссылки, остальные поля игнорируются. */
export const validateOpenArgs = (value: unknown): TaskRef | null => validateRef(value);

export function validateSettings(value: unknown): TrackerSettings | null {
  if (typeof value !== 'object' || value === null) return null;
  const { github, gitlab } = value as Record<string, unknown>;
  return typeof github === 'boolean' && typeof gitlab === 'boolean' ? { github, gitlab } : null;
}
