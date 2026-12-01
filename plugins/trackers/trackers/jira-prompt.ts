// Начальный промпт сессии по задаче Jira (FR-11008). Перенесено из src/main/jira.ts ai-cyborg (`jiraPrompt`, `validateJiraStart`) и src/main/mrs.ts (`validateSessionStart`, ветка `jira`);
// встроенный текст `jira.start` и `fillPrompt` - общие, в prompts.ts плагина.
// В промпт попадает только проверенный ключ задачи: название, описание и автор (чужой текст) не попадают никогда.

import { KEY_RE } from './jira-cli.ts';
import { DEFAULT_PROMPTS, fillPrompt } from './prompts.ts';

/** Начальный промпт сессии по задаче: только ключ. */
export const jiraPrompt = (key: string, template: string = DEFAULT_PROMPTS['jira.start'].text): string => fillPrompt(template, { jira_key: key });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Аргумент старта `{ jira: { key } }`: ключ или null, если ключ не по форме. */
export function validateJiraStart(value: unknown): string | null {
  const key = isRecord(value) ? value.key : undefined;
  return typeof key === 'string' && KEY_RE.test(key) ? key : null;
}

/**
 * Аргумент старта сессии целиком: источник `jira` должен быть единственным (рядом с `task` или `mr` - отказ), чужие поля внутри `jira` игнорируются.
 * Возвращает промпт или null. `template` - текст промпта из настроек, иначе встроенный.
 */
export function jiraStartPrompt(value: unknown, template?: string): string | null {
  if (!isRecord(value)) return null;
  if (value.jira === undefined || value.task !== undefined || value.mr !== undefined) return null;
  const key = validateJiraStart(value.jira);
  return key ? jiraPrompt(key, template) : null;
}
