// Инструменты паспорта для сессий агента (ai-cyborg: src/main/session-tools.ts): описания и проверка аргументов. Отдаются только своей вкладке.

import type { AgentToolSpec } from '@cyborg-harness/contracts';
import { MAX_ANSWER, MAX_SOURCE, type PassportFs } from './files.ts';
import { capabilityById, type ProbeOutcome } from './model.ts';
import { inside, resolve } from './paths.ts';
import { CLOSE_PASSPORT_ITEM_TOOL, LIST_PASSPORT_ITEMS_TOOL, REPORT_PASSPORT_TOOL } from './prompts.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function reportPassportTool(): AgentToolSpec {
  return {
    name: REPORT_PASSPORT_TOOL,
    description:
      'Сдаёт итог пробы паспорта проекта одним вызовом: по каждой способности из задания - ответ и источник. ' +
      'Cyborg сам проверяет источник (файл внутри рабочей копии, строка не за концом файла): несуществующий источник даёт исход «выдумывает». ' +
      'Ответ - ошибка с причиной: поправь запись и вызови снова.',
    inputSchema: {
      type: 'object',
      properties: {
        capabilities: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Идентификатор способности из задания.' },
              outcome: { type: 'string', enum: ['found', 'unknown'], description: 'found - ответ найден; unknown - в проекте ответа нет.' },
              answer: { type: 'string', description: 'Ответ на вопрос способности текстом.' },
              source: { type: 'string', description: 'Путь файла от корня рабочей копии, при желании со строкой: docs/a.md:12.' },
            },
            required: ['id', 'outcome'],
            additionalProperties: false,
          },
        },
      },
      required: ['capabilities'],
      additionalProperties: false,
    },
  };
}

export function listPassportItemsTool(): AgentToolSpec {
  return {
    name: LIST_PASSPORT_ITEMS_TOOL,
    description:
      'Открытые пункты паспорта проекта, те же, что считает точка: способности с пробелом - id, имя, вопрос, репозиторий, причины (пробел по файлу либо исход пробы); пункты указателя неглавных репозиториев (closable: false) - закрываются правкой index.md, а не закрытием; заметки для человека. Пунктов нет - «Открытых пунктов нет.» ' +
      'Файлы способностей проверяются в дереве этой сессии (её worktree, если она в него ушла), исходы пробы, «Не нужно» и закрытия - по рабочей копии. ' +
      'Вызывай в начале и после каждого пункта.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
}

export function closePassportItemTool(dirs: readonly string[]): AgentToolSpec {
  return {
    name: CLOSE_PASSPORT_ITEM_TOOL,
    description:
      'Закрывает пункт паспорта, когда информации достаточно для вопроса способности и человек словами согласился с итогом. Cyborg проверяет механически: у файла способности нет пробела по файлам, source - существующий файл дерева сессии; отказ приходит с причиной - поправь и вызови снова. ' +
      'Пункт, у которого был только пробел по файлу, после правки файла уходит из списка сам: его не закрывают. Файлы паспорта и документы Cyborg не правит. Отметка пишется в рабочую копию, не в ветку: из worktree окно засчитает её после слияния. Вызов человек подтверждает в терминале.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Идентификатор способности из списка открытых пунктов.' },
        repo: { type: 'string', enum: [...dirs], description: 'Репозиторий пункта, как в списке.' },
        answer: { type: 'string', minLength: 1, description: 'Ответ на вопрос способности и где он записан, одной-двумя фразами: та сводка, с которой согласился человек.' },
        source: { type: 'string', minLength: 1, description: 'Документ проекта с ответом: путь от корня репозитория, при желании со строкой: docs/a.md:12.' },
      },
      required: ['id', 'repo', 'answer', 'source'],
      additionalProperties: false,
    },
  };
}

export interface ProbeItem {
  readonly id: string;
  readonly outcome: 'found' | 'unknown';
  readonly answer: string;
  readonly source: string;
}

/** Аргументы report_passport: лишнее и неизвестное - отказ с причиной, которую видит модель. */
export function validateProbeReport(value: unknown, expected: readonly string[]): ProbeItem[] | string {
  if (!isRecord(value) || !Array.isArray(value.capabilities)) return 'capabilities - массив';
  const items: ProbeItem[] = [];
  const seen = new Set<string>();
  for (const raw of value.capabilities as unknown[]) {
    if (!isRecord(raw) || typeof raw.id !== 'string') return 'каждая запись - объект с id';
    if (!expected.includes(raw.id)) return `способность ${raw.id} в пробе не участвует`;
    if (seen.has(raw.id)) return `способность ${raw.id} названа дважды`;
    seen.add(raw.id);
    if (raw.outcome !== 'found' && raw.outcome !== 'unknown') return `${raw.id}: outcome - found или unknown`;
    const answer = typeof raw.answer === 'string' ? raw.answer.trim().slice(0, MAX_ANSWER) : '';
    const source = typeof raw.source === 'string' ? raw.source.trim().slice(0, MAX_SOURCE) : '';
    items.push({ id: raw.id, outcome: raw.outcome, answer, source });
  }
  const missing = expected.filter((id) => !seen.has(id));
  if (missing.length) return `нет ответа по способностям: ${missing.join(', ')}`;
  return items;
}

export interface CloseItem {
  readonly id: string;
  readonly repo: string;
  readonly answer: string;
  readonly source: string;
}

/** Аргументы close_passport_item: лишнее и неизвестное - отказ с причиной, которую видит модель (по образцу validateProbeReport). */
export function validateCloseItem(value: unknown, repos: readonly string[]): CloseItem | string {
  if (!isRecord(value)) return 'аргументы - объект {id, repo, answer, source}';
  if (typeof value.id !== 'string' || !capabilityById(value.id)) return `способности ${String(value.id)} нет: id берётся из ${LIST_PASSPORT_ITEMS_TOOL}`;
  if (typeof value.repo !== 'string' || !repos.includes(value.repo)) return `репозиторий ${String(value.repo)} не входит в проект`;
  const answer = typeof value.answer === 'string' ? value.answer.trim().slice(0, MAX_ANSWER) : '';
  const source = typeof value.source === 'string' ? value.source.trim().slice(0, MAX_SOURCE) : '';
  if (!answer) return 'answer пуст: одной-двумя фразами, что зафиксировано в документах';
  if (!source) return 'source пуст: путь документа от корня репозитория, при желании со строкой: docs/a.md:12';
  return { id: value.id, repo: value.repo, answer, source };
}

/** Механическая проверка источника (FR-20007): файл внутри рабочей копии, не каталог, строка не за концом. */
export async function sourceResolves(fs: PassportFs, source: string, repos: readonly string[]): Promise<boolean> {
  const m = /^(.+?)(?::(\d+))?$/.exec(source.trim());
  if (!m || !m[1] || m[1].includes('\0')) return false;
  const line = m[2] === undefined ? null : Number(m[2]);
  for (const repo of repos) {
    try {
      const real = await fs.realpath(resolve(repo, m[1]));
      if (!inside(real, await fs.realpath(repo))) continue;
      if ((await fs.stat(real)).kind !== 'file') continue;
      if (line !== null) {
        if (line < 1) continue;
        const text = await fs.readText(real);
        const count = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
        if (line > count) continue;
      }
      return true;
    } catch {
      // нет файла или он вне репозиториев (шлюз не пускает): пробуем следующий репозиторий
    }
  }
  return false;
}

export async function probeOutcome(fs: PassportFs, item: ProbeItem, repos: readonly string[]): Promise<ProbeOutcome> {
  if (item.outcome === 'unknown') return 'unknown';
  return item.source && (await sourceResolves(fs, item.source, repos)) ? 'found' : 'invented';
}
