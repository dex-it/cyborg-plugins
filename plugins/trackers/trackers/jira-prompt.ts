// Начальный промпт сессии по задаче Jira (FR-11008). Перенесено из src/main/prompts.ts (`jira.start`, `fillPrompt`) и src/main/jira.ts (`jiraPrompt`, `validateJiraStart`) ai-cyborg.
// В промпт попадает только проверенный ключ задачи: название, описание и автор (чужой текст) не попадают никогда.

import { KEY_RE } from './jira-cli.ts';

/** Встроенный промпт `jira.start`: то, что приложение отправляло до появления файла настроек. Подстановка: `{jira_key}`. */
export const JIRA_START_PROMPT =
  'Задача Jira {jira_key}: прочитай её (jira issue view {jira_key} --comments 5), разберись в постановке и предложи план работ. Код не правь, пока я не подтвержу план.';

const ANY_PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Один проход: подставленное значение заново не разбирается; неизвестная подстановка остаётся как есть. */
export const fillPrompt = (template: string, values: Readonly<Record<string, string>>): string =>
  template.replace(ANY_PLACEHOLDER, (all, name: string) => values[name] ?? all);

/** Начальный промпт сессии по задаче: только ключ. */
export const jiraPrompt = (key: string, template: string = JIRA_START_PROMPT): string => fillPrompt(template, { jira_key: key });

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
