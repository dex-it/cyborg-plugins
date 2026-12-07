// Файл проекта `<главный репозиторий>/.cyborg/project.json` (ai-cyborg: src/main/project-config.ts, ADR-0014 п.14, ADR-0022 п.12): общее для команды, коммитит человек.
// Чтение и запись - через шлюз ядра (`ctx.os.fs`), поэтому модуль берёт его аргументом и ничего не знает о ядре. Разделы `commands` и `actions` здесь не разбираются:
// их формат - дело плагина-владельца (`cyborg.projects` 1.1: `projectFile`, `writeProjectFile`).

import type { OsFs } from '@cyborg-harness/contracts';
import type { Project } from './model.ts';

export const PROJECT_DIR = '.cyborg';
export const PROJECT_FILE = 'project.json';

export type ProjectFs = Pick<OsFs, 'list' | 'stat' | 'realpath' | 'readText' | 'writeText' | 'mkdir'>;

const join = (dir: string, name: string): string => `${dir.replace(/\/+$/, '')}/${name}`;
export const projectDirOf = (repo: string): string => join(repo, PROJECT_DIR);
export const projectFileOf = (repo: string): string => join(projectDirOf(repo), PROJECT_FILE);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const codeOf = (e: unknown): string => (isRecord(e) || e instanceof Error ? String((e as { code?: unknown }).code ?? '') : '');
/** Пути нет или он плагину не открыт (репозиторий не принят корнем): файла проекта для плагина нет. */
const isAbsent = (e: unknown): boolean => ['NotFound', 'PermissionDenied', 'ENOENT', 'ENOTDIR'].includes(codeOf(e));

/** Главный репозиторий проекта: отметка человека, если она входит в `repos`, иначе первый репозиторий; репозиториев нет - null. */
export function mainRepoOf(project: { readonly id: string; readonly repos: readonly string[] }, mains: Readonly<Record<string, string>>): string | null {
  const mark = Object.hasOwn(mains, project.id) ? mains[project.id] : undefined;
  return mark !== undefined && project.repos.includes(mark) ? mark : (project.repos[0] ?? null);
}

/** Главные репозитории, общие для нескольких проектов: общие поля одного файла достались бы им всем, поэтому они остаются в записях воркспейса. */
export function sharedMains(projects: readonly Project[], mains: Readonly<Record<string, string>>): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const p of projects) {
    const main = mainRepoOf(p, mains);
    if (main === null) continue;
    if (seen.has(main)) shared.add(main);
    seen.add(main);
  }
  return shared;
}

export type ProjectFileRead = { readonly kind: 'absent' } | { readonly kind: 'ok'; readonly data: Readonly<Record<string, unknown>> } | { readonly kind: 'problem'; readonly problem: string };

const absent: ProjectFileRead = { kind: 'absent' };

/**
 * Файл проекта репозитория: нет - `absent`; символьная ссылка, не прочитан, не JSON или не версия 1 - `problem`, файл не трогается.
 * Ссылка на месте `.cyborg` или `project.json` увела бы чтение и запись в другое место: вид записи берётся из списка каталога, а не раскрытием пути.
 */
export async function readProjectFile(fs: ProjectFs, repo: string): Promise<ProjectFileRead> {
  const dir = projectDirOf(repo);
  const file = projectFileOf(repo);
  const linked = (path: string): ProjectFileRead => ({ kind: 'problem', problem: `${path} - символьная ссылка, файл проекта не читается` });
  let text: string;
  try {
    const home = (await fs.list(repo)).find((e) => e.name === PROJECT_DIR);
    if (home?.kind === 'link') return linked(dir);
    if (home?.kind !== 'dir') return absent;
    const entry = (await fs.list(dir)).find((e) => e.name === PROJECT_FILE);
    if (!entry) return absent;
    if (entry.kind === 'link') return linked(file);
    text = await fs.readText(file);
  } catch (error) {
    if (isAbsent(error)) return absent;
    return { kind: 'problem', problem: `Файл проекта ${file} не прочитан (${codeOf(error) || messageOf(error)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { kind: 'problem', problem: `Файл проекта ${file} не разобран (${messageOf(error)})` };
  }
  if (!isRecord(parsed)) return { kind: 'problem', problem: `Файл проекта ${file}: нужен объект { "version": 1, ... }` };
  if (parsed.version !== 1) return { kind: 'problem', problem: `Файл проекта ${file}: версия ${JSON.stringify(parsed.version)} не поддерживается, нужна 1` };
  return { kind: 'ok', data: parsed };
}

const ORDER = ['version', 'name', 'description', 'trackers', 'jira', 'commands', 'actions'];

/**
 * Читает файл проекта (нет - `{ version: 1 }`), даёт `change` его поправить и пишет атомарно (`fs.writeText` ядра: временный файл и `rename`).
 * Негодный файл и ссылки - исключение; репозиторий, которого нет, не создаётся.
 */
export async function writeProjectFile(fs: ProjectFs, repo: string, change: (data: Record<string, unknown>) => void): Promise<void> {
  const read = await readProjectFile(fs, repo);
  if (read.kind === 'problem') throw new Error(`${read.problem}: исправьте его, запись не выполнена`);
  const data: Record<string, unknown> = read.kind === 'ok' ? { ...read.data } : { version: 1 };
  change(data);
  const keys = [...ORDER.filter((k) => data[k] !== undefined), ...Object.keys(data).filter((k) => !ORDER.includes(k))];
  const ordered = Object.fromEntries(keys.map((k) => [k, data[k]]));
  if ((await fs.stat(repo)).kind !== 'dir') throw new Error(`Репозиторий ${repo} не каталог`);
  const dir = projectDirOf(repo);
  await fs.mkdir(dir);
  if ((await fs.realpath(dir)) !== projectDirOf(await fs.realpath(repo))) throw new Error(`${PROJECT_DIR} ведёт за пределы репозитория: запись не выполнена`);
  await fs.writeText(projectFileOf(repo), `${JSON.stringify(ordered, null, 2)}\n`);
}

/** Имя и описание из файла поверх записи воркспейса: негодное значение поля оставляет значение записи. */
export function withFileFields(project: Project, data: Readonly<Record<string, unknown>>): Project {
  return {
    ...project,
    name: typeof data.name === 'string' && data.name.trim() !== '' ? data.name.trim() : project.name,
    description: typeof data.description === 'string' ? data.description : project.description,
  };
}

/** Ключи файла, которыми владеют поставщики `cyborg.project-settings` (общие для команды значения их секций). */
export const SETTINGS_KEYS = ['trackers', 'jira'] as const;
/** Ключи файла, которые пишет их плагин через `cyborg.projects` (`writeProjectFile`). */
export const OWNER_KEYS = ['commands', 'actions'] as const;

/** Значение в виде, не зависящем от порядка ключей: по нему решается, изменилось ли что-то. */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
