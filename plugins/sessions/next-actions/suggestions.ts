// Кнопки, которые предлагает модель (фича 12, FR-12007): инструкция сессии и проверка предложенного.
// Правила проверки перенесены из src/main/suggestions.ts и src/main/commands.ts ai-cyborg (якорь 6fd308f): ответ модели недоверенный.
// Источник другой: аргументы инструмента вместо комментария в конце ответа, разбирать хвост сообщения не нужно.
import type { SessionAction } from '@cyborg-harness/contracts';

export const SUGGEST_TOOL = 'suggest_actions';
export const SUGGEST_MAX = 2;
export const LABEL_MAX = 40;
export const TEXT_MAX = 2000;
export const DESCRIPTION_MAX = 200;
/** Записей сверх этого числа не смотрим (предел набора кнопок ai-cyborg). */
const RAW_MAX = 30;
/** Список длиннее разбирать не стоит: две кнопки по пределам выше умещаются с запасом. */
const SUGGEST_BLOCK_MAX = 20_000;
const SHELL_PREFIX = '!';
const SLASH_PREFIX = '/';
const ELLIPSIS = '…';
/**
 * Управляющие символы: C0 и C1 (в том числе U+009B, 8-битный CSI), разделители строк U+2028 и U+2029 и переопределения направления текста
 * (U+202A-202E, U+2066-2069): последние маскируют подпись и текст кнопки. Нули ширины и ZWJ допустимы (эмодзи).
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Инструкция сессии: когда и в каком виде предлагать кнопки (фрагмент системного промпта). */
export const SUGGEST_PROMPT =
  `Если после ответа человеку понятны 1-${String(SUGGEST_MAX)} следующих шага, последним действием хода вызови инструмент ${SUGGEST_TOOL}: ` +
  `{"actions":[{"label":"подпись до ${String(LABEL_MAX)} знаков","text":"реплика человека к тебе, одной строкой"}]}. ` +
  '"submit":true добавляй, только если реплику можно отправить без правки; иначе поле не пиши, и человек допишет реплику сам. ' +
  'Реплика не начинается с «!». ' +
  'Не очевидно, что делать дальше, - не вызывай. В тексте ответа вызов не упоминай.';

/** Кнопка с подсказкой: `description` сверх `SessionAction` ядра, его показывает `sessions` в подсказке (FR-12008). */
export interface Suggestion extends SessionAction {
  readonly description?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Подпись длиннее LABEL_MAX кодовых единиц режется по границе кодовой точки (пара суррогатов целиком) и получает «…».
 * Снимаются только пробелы U+0020: trim() снял бы перевод строки и прочие управляющие символы до проверки CONTROL.
 */
function fitLabel(label: string): string {
  const spaced = label.replace(/^ +| +$/g, '');
  if (spaced.length <= LABEL_MAX) return label;
  let cut = '';
  for (const ch of spaced) {
    if (cut.length + ch.length + ELLIPSIS.length > LABEL_MAX) break;
    cut += ch;
  }
  return cut.replace(/ +$/, '') + ELLIPSIS;
}

/** Одна запись: негодная отбрасывается целиком, негодное описание - только описание. Прочие поля (`hotkey`, `disabled`) не берутся. */
function readOne(item: unknown): Suggestion | null {
  if (!isRecord(item) || typeof item.label !== 'string') return null;
  const label = fitLabel(item.label);
  const { text, submit, description } = item;
  if (!label.trim() || label.trim().length > LABEL_MAX || CONTROL.test(label)) return null;
  if (typeof text !== 'string' || !text.trim() || text.length > TEXT_MAX || CONTROL.test(text)) return null;
  if (submit !== undefined && typeof submit !== 'boolean') return null;
  const said = text.trim();
  // Claude Code выполняет ввод с «!» как команду оболочки без запроса разрешения (режим shell): такая реплика отбрасывается.
  if (said.startsWith(SHELL_PREFIX)) return null;
  const described = typeof description === 'string' && description.trim() !== '' && description.length <= DESCRIPTION_MAX && !CONTROL.test(description);
  return {
    label: label.trim(),
    text: said,
    // Команда Claude Code («/») от модели только вставляется: Enter нажимает человек.
    submit: submit === true && !said.startsWith(SLASH_PREFIX),
    ...(described && { description: (description as string).trim() }),
  };
}

/** Кнопки из аргумента инструмента: не больше SUGGEST_MAX, повтор подписи (без учёта регистра) отброшен. */
export function readSuggestions(raw: unknown): Suggestion[] {
  if (!Array.isArray(raw) || JSON.stringify(raw).length > SUGGEST_BLOCK_MAX) return [];
  const seen = new Set<string>();
  const out: Suggestion[] = [];
  for (const item of raw.slice(0, RAW_MAX)) {
    const suggestion = readOne(item);
    if (!suggestion) continue;
    const key = suggestion.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(suggestion);
    if (out.length === SUGGEST_MAX) break;
  }
  return out;
}
