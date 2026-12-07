// Инструменты кнопок для сессий (FR-15012): человек просит «добавь кнопку …», и она появляется без окна и правки файлов. Перенос `buttonTools`
// из src/main/session-tools.ts ai-cyborg (0406ec7) на `cyborg.agent-tool`: локальные и удалённые сессии получают их с сервера MCP `sessions`.

import type { AgentTool, AgentToolSpec } from '@cyborg-harness/contracts';
import type { ButtonsService } from './service.ts';

export const LIST_BUTTONS_TOOL = 'list_buttons';
export const ADD_BUTTON_TOOL = 'add_button';
export const UPDATE_BUTTON_TOOL = 'update_button';
export const DISABLE_BUTTON_TOOL = 'disable_button';
export const BUTTON_TOOLS = [LIST_BUTTONS_TOOL, ADD_BUTTON_TOOL, UPDATE_BUTTON_TOOL, DISABLE_BUTTON_TOOL];

const LAYER_SCHEMA = { type: 'string', enum: ['workspace', 'all'], description: 'workspace (по умолчанию) - кнопки этого проекта; all - все проекты: только если человек сам сказал «во все проекты».' };
const PLACE_SCHEMA = {
  type: 'string',
  enum: ['bar', 'mr', 'task', 'jira'],
  description: 'bar (по умолчанию) - кнопка полосы сессии; mr, task, jira - кнопки запуска новой сессии у MR, задачи GitHub/GitLab, задачи Jira (только layer: "all").',
};
const TEXT =
  'Реплика, которую кнопка отправит сессии, одной строкой; не начинается с «!». Текст с «/» в начале только вставляется без Enter. У полосы работают подстановки {branch}, {pr}, {task}. У кнопок запуска - промпт новой сессии с подстановками места ({mr_url}; {task_url}, {status_command}; {jira_key}).';
const HOTKEY = 'Сочетание клавиш вида «Alt+M» или «F5». Передавай, только если человек сам назвал сочетание; сам не выбирай. Занятое сочетание запись верхнего слоя забирает у нижней.';

export function buttonToolSpecs(): AgentToolSpec[] {
  return [
    {
      name: LIST_BUTTONS_TOOL,
      description: 'Действующий набор кнопок этого проекта по местам (bar, mr, task, jira): подпись, текст, сочетание, происхождение, выключена ли, в каком слое изменена. Вызови перед add_button, update_button и disable_button, чтобы не завести дубль.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: ADD_BUTTON_TOOL,
      description: 'Добавляет кнопку по просьбе человека: полосы сессии (в слой проекта) либо кнопку запуска новой сессии у MR, задачи или Jira (только layer: "all"). Подпись, занятая в действующем наборе, - отказ: поменять - update_button. Вызов подтверждает человек; у полосы появится уведомление с «Отменить».',
      inputSchema: {
        type: 'object',
        properties: {
          place: PLACE_SCHEMA,
          label: { type: 'string', minLength: 1, description: 'Подпись до 40 знаков.' },
          text: { type: 'string', minLength: 1, description: TEXT },
          submit: { type: 'boolean', description: 'true - с Enter, по умолчанию только вставить (только полоса).' },
          hotkey: { type: 'string', description: HOTKEY },
          description: { type: 'string', description: 'Подсказка кнопки.' },
          layer: LAYER_SCHEMA,
        },
        required: ['label', 'text'],
        additionalProperties: false,
      },
    },
    {
      name: UPDATE_BUTTON_TOOL,
      description: 'Меняет названные поля кнопки: у общей кнопки в проекте - частичной записью, остальные поля берутся снизу. Подпись унаследованной кнопки не меняется. Вызов подтверждает человек.',
      inputSchema: {
        type: 'object',
        properties: {
          place: PLACE_SCHEMA,
          label: { type: 'string', minLength: 1, description: 'Подпись кнопки.' },
          layer: LAYER_SCHEMA,
          text: { type: 'string', description: `${TEXT} Новый text без submit значит «только вставить».` },
          submit: { type: 'boolean' },
          hotkey: { type: ['string', 'null'], description: `${HOTKEY} null снимает сочетание.` },
          description: { type: 'string' },
          new_label: { type: 'string', description: 'Новая подпись: только у своей кнопки слоя.' },
          reset: { type: 'array', items: { type: 'string', enum: ['text', 'submit', 'hotkey', 'description'] }, description: 'Поля, которые вернуть к значению снизу.' },
        },
        required: ['label'],
        additionalProperties: false,
      },
    },
    {
      name: DISABLE_BUTTON_TOOL,
      description: 'Выключает кнопку в слое (запись пропадает с полосы и освобождает сочетание) или включает обратно: disabled: false. Встроенные кнопки запуска не выключаются. Вызов подтверждает человек.',
      inputSchema: {
        type: 'object',
        properties: { place: PLACE_SCHEMA, label: { type: 'string', minLength: 1 }, layer: LAYER_SCHEMA, disabled: { type: 'boolean', description: 'true (по умолчанию) - выключить, false - включить.' } },
        required: ['label'],
        additionalProperties: false,
      },
    },
  ];
}

/** `written` - после записи: полоса и окно перечитывают файлы. */
export function buttonAgentTool(service: ButtonsService, written: () => Promise<void>): AgentTool {
  const ops: Record<string, (sessionId: string, input: unknown) => Promise<string>> = {
    [ADD_BUTTON_TOOL]: (id, input) => service.add(id, input),
    [UPDATE_BUTTON_TOOL]: (id, input) => service.update(id, input),
    [DISABLE_BUTTON_TOOL]: (id, input) => service.disable(id, input),
  };
  return {
    tools: () => buttonToolSpecs(),
    async call(name, input, session) {
      try {
        if (name === LIST_BUTTONS_TOOL) return { text: await service.list() };
        const op = Object.hasOwn(ops, name) ? ops[name] : undefined;
        if (!op) return { text: `инструмента ${name} нет`, isError: true };
        const text = await op(session.sessionId, input);
        await written();
        return { text };
      } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), isError: true };
      }
    },
  };
}
