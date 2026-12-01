// Jira проекта (FR-11001, FR-11012, ADR-0013): включена ли и какие проекты Jira показываются; пусто - проект, сохранённый `jira init`.
// Перенесено из src/main/projects.ts ai-cyborg (`readJira`, `validateJira`, `keysOf`) без изменения правил.

import { MAX_JIRA_PROJECTS, PROJECT_KEY } from './jira-keys.ts';

export interface JiraSettings {
  readonly enabled: boolean;
  /** Ключи проектов Jira в верхнем регистре, без повторов, не больше MAX_JIRA_PROJECTS. */
  readonly projects: readonly string[];
}

/** Ключи из поля: строки по форме, в верхнем регистре, без повторов; null - что-то не по форме либо больше предела. */
function keysOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_JIRA_PROJECTS) return null;
  const keys: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || !PROJECT_KEY.test(item)) return null;
    const key = item.toUpperCase();
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Поле Jira из файла: не обычный объект - null (поле считается отсутствующим); неверные ключи отбрасываются. */
export function readJira(value: unknown): JiraSettings | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const projects = Array.isArray(raw.projects) ? (raw.projects as unknown[]).filter((k): k is string => typeof k === 'string' && PROJECT_KEY.test(k)).slice(0, MAX_JIRA_PROJECTS) : [];
  return { enabled: raw.enabled === true, projects: [...new Set(projects.map((k) => k.toUpperCase()))] };
}

/** Jira проекта при сохранении: нет поля - допустимо (выключена); есть - булев enabled и ключи по форме; иначе null. */
export function validateJira(value: unknown): JiraSettings | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { enabled, projects } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean') return null;
  const keys = keysOf(projects);
  return keys ? { enabled, projects: keys } : null;
}
