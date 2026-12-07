import { taskUrl, type TaskRef } from './refs.ts';

// Первое сообщение сессии из кнопок (src/main/prompts.ts ai-cyborg, встроенные тексты). Значения подставляются только из проверенных ссылок и ключей:
// название, ветки и автор (чужой текст) в промпт не попадают (FR-1012, FR-1018). Свой текст даёт `command-buttons` (`cyborg.prompts`); без него идут эти встроенные.

export type PromptId = 'mr.review' | 'mr.rework' | 'mr.ci' | 'task.start' | 'jira.start';

export interface PromptTemplate {
  readonly text: string;
  readonly description: string;
}

/** Подстановки каждого промпта. */
export const PROMPT_PLACEHOLDERS: Readonly<Record<PromptId, readonly string[]>> = {
  'mr.review': ['mr_url'],
  'mr.rework': ['mr_url'],
  'mr.ci': ['mr_url'],
  'task.start': ['task_url', 'status_command'],
  'jira.start': ['jira_key'],
};

export const PROMPT_IDS = Object.keys(PROMPT_PLACEHOLDERS) as PromptId[];

/** Встроенные промпты: то, что приложение отправляло до появления файла настроек. */
export const DEFAULT_PROMPTS: Readonly<Record<PromptId, PromptTemplate>> = {
  'mr.review': {
    text: '/dex-auto:auto review {mr_url}',
    description: 'Кнопка «Ревью» у MR (список MR и карточка «Статус»): запрос ревью слеш-командой плагина dex-auto. Подстановка: {mr_url} - ссылка на MR.',
  },
  'mr.rework': {
    text: 'Разбери замечания к MR {mr_url}: переключись на его ветку и доработай её по замечаниям ревью.',
    description: 'Кнопка «Доработать» у MR: разобрать замечания ревью. Подстановка: {mr_url} - ссылка на MR.',
  },
  'mr.ci': {
    text: 'Пайплайн MR {mr_url} упал: найди причину в логах упавших заданий, переключись на ветку MR и исправь её.',
    description: 'Кнопка «CI» у MR (в том числе в «Статусе»): разобрать упавший пайплайн. Подстановка: {mr_url} - ссылка на MR.',
  },
  'task.start': {
    text: 'Ознакомься с задачей {task_url}. Когда приступишь к работе, смени её статус в трекере ({status_command}), чтобы было видно, что задача в работе.',
    description: 'Сессия по задаче GitHub или GitLab. Подстановки: {task_url} - ссылка на задачу, {status_command} - «gh issue edit» либо «glab issue update».',
  },
  'jira.start': {
    text: 'Задача Jira {jira_key}: прочитай её (jira issue view {jira_key} --comments 5), разберись в постановке и предложи план работ. Код не правь, пока я не подтвержу план.',
    description: 'Сессия по задаче Jira. Подстановка: {jira_key} - ключ задачи.',
  },
};

const ANY_PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Один проход: подставленное значение заново не разбирается. */
export const fillPrompt = (template: string, values: Readonly<Record<string, string>>): string => template.replace(ANY_PLACEHOLDER, (all, name: string) => values[name] ?? all);

/** Начальный промпт сессии по задаче. Собирается из проверенного TaskRef: название задачи (чужой текст) в него не попадает. */
export function taskPrompt(ref: TaskRef, template: string = DEFAULT_PROMPTS['task.start'].text): string {
  return fillPrompt(template, { task_url: taskUrl(ref), status_command: ref.kind === 'github' ? 'gh issue edit' : 'glab issue update' });
}

/** Подпись своей кнопки из аргумента команды: строка по форме подписи или ничего. */
export const buttonOf = (value: unknown): string | undefined => {
  const button = typeof value === 'object' && value !== null ? (value as { button?: unknown }).button : undefined;
  if (button === undefined) return undefined;
  if (typeof button !== 'string' || !button || button.length > 200) throw new Error('Некорректная подпись кнопки');
  return button;
};
