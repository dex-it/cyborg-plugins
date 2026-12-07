// Инструменты кнопок для сессий (FR-15012): человек просит «добавь кнопку …», и она появляется без окна и правки файлов. Перенос `buttonTools`
// из src/main/session-tools.ts ai-cyborg (0406ec7) на `cyborg.agent-tool`: локальные и удалённые сессии получают их с сервера MCP `sessions`.

import type { AgentTool, AgentToolSpec } from '@cyborg-harness/contracts';
import { GESTURES } from './actions.ts';
import type { ButtonsService } from './service.ts';

export const LIST_BUTTONS_TOOL = 'list_buttons';
export const ADD_BUTTON_TOOL = 'add_button';
export const UPDATE_BUTTON_TOOL = 'update_button';
export const DISABLE_BUTTON_TOOL = 'disable_button';
export const BUTTON_TOOLS = [LIST_BUTTONS_TOOL, ADD_BUTTON_TOOL, UPDATE_BUTTON_TOOL, DISABLE_BUTTON_TOOL];

const LAYER_SCHEMA = { type: 'string', enum: ['workspace', 'all'], description: 'workspace (по умолчанию) - кнопки этого проекта; all - все проекты: только если человек сам сказал «во все проекты».' };
const PLACE_SCHEMA = {
  type: 'string',
  enum: ['bar', 'tree', 'mr', 'task', 'jira'],
  description: 'bar (по умолчанию) - кнопка полосы сессии; tree - пункт меню строки дерева файлов (правый клик, жест, сочетание); mr, task, jira - кнопки запуска новой сессии у MR, задачи GitHub/GitLab, задачи Jira (только layer: "all").',
};
const TEXT =
  'У kind agent - реплика, которую кнопка отправит сессии, одной строкой; не начинается с «!». Текст с «/» в начале только вставляется без Enter. У kind console - команда оболочки как есть. У кнопок запуска - промпт новой сессии с подстановками места ({mr_url}; {task_url}, {status_command}; {jira_key}).';
const ACTIONS_ABOUT =
  ' Вид действия (только bar и tree): kind agent (по умолчанию) - text уходит репликой в сессию; kind console - text - команда оболочки, идёт в окне терминала (mode: terminal) или в фоне (mode: background), mode обязателен. ' +
  'Подстановки: в дереве {path}, {rel}, {dir}, {name}, {root}, {branch}, {pr}, {task}; у полосы {branch}, {pr}, {task}. ' +
  'Пункт дерева показывается у строк по applies (file, dir, root, any) и маске имени mask (шаблоны через запятую, например «*.ts, *.md»). ' +
  'Запускает действие только человек: инструмента запуска нет. Консольная команда, заведённая или изменённая тобой, не одобрена: перед первым запуском человек подтвердит её текст либо одобрит, сохранив слой в окне «Кнопки».';
const KIND_SCHEMA = { type: 'string', enum: ['agent', 'console'], description: 'agent - реплика сессии; console - команда оболочки. Встроенные пункты дерева не заводятся.' };
const MODE_SCHEMA = { type: 'string', enum: ['terminal', 'background'], description: 'Только у console: terminal - в окне терминала, background - в фоне с итогом на панели «Фоновые команды».' };
const APPLIES_SCHEMA = { type: 'string', enum: ['file', 'dir', 'root', 'any'], description: 'Только tree: у каких строк показывать пункт.' };
const MASK_SCHEMA = { type: 'string', description: 'Только tree: маска имени строки, шаблоны через запятую; пусто - любое имя.' };
const GESTURE = 'Только tree: жест мыши по строке. Передавай, только если человек сам назвал жест; сам не выбирай.';
const HOTKEY = 'Сочетание клавиш вида «Alt+M» или «F5». Передавай, только если человек сам назвал сочетание; сам не выбирай. Занятое сочетание запись верхнего слоя забирает у нижней.';

export function buttonToolSpecs(): AgentToolSpec[] {
  return [
    {
      name: LIST_BUTTONS_TOOL,
      description: 'Действующий набор кнопок и пунктов этого проекта по местам (bar, tree, mr, task, jira): подпись, вид, текст, режим, сочетание, жест, происхождение, выключена ли, в каком слое изменена; у консольных - одобрена ли. В tree видны и встроенные пункты (kind builtin). Вызови перед add_button, update_button и disable_button, чтобы не завести дубль.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: ADD_BUTTON_TOOL,
      description: 'Добавляет кнопку по просьбе человека: полосы сессии, пункт дерева файлов (в слой проекта) либо кнопку запуска новой сессии у MR, задачи или Jira (только layer: "all"). Подпись, занятая в действующем наборе или встроенным пунктом дерева, - отказ: поменять - update_button. Вызов подтверждает человек; у полосы появится уведомление с «Отменить».' + ACTIONS_ABOUT,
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
          kind: KIND_SCHEMA,
          mode: MODE_SCHEMA,
          applies: APPLIES_SCHEMA,
          mask: MASK_SCHEMA,
          gesture: { type: 'string', enum: [...GESTURES], description: GESTURE },
        },
        required: ['label', 'text'],
        additionalProperties: false,
      },
    },
    {
      name: UPDATE_BUTTON_TOOL,
      description: 'Меняет названные поля кнопки или пункта дерева: у встроенной и общей записи в проекте - частичной записью, остальные поля берутся снизу. Подпись унаследованной записи не меняется. Вид (kind) меняется только вместе с text. Новый text консольной команды снова не одобрен; смена одного mode одобрение сохраняет. Вызов подтверждает человек.' + ACTIONS_ABOUT,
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
          kind: KIND_SCHEMA,
          mode: MODE_SCHEMA,
          applies: APPLIES_SCHEMA,
          mask: MASK_SCHEMA,
          gesture: { type: ['string', 'null'], enum: [...GESTURES, null], description: `${GESTURE} null снимает жест.` },
          reset: { type: 'array', items: { type: 'string', enum: ['text', 'submit', 'hotkey', 'description', 'applies', 'mask', 'gesture'] }, description: 'Поля, которые вернуть к значению снизу (applies, mask, gesture - только tree).' },
        },
        required: ['label'],
        additionalProperties: false,
      },
    },
    {
      name: DISABLE_BUTTON_TOOL,
      description: 'Выключает кнопку или пункт дерева в слое (запись пропадает с полосы или из меню и освобождает сочетание и жест) или включает обратно: disabled: false. Встроенные кнопки запуска не выключаются. Вызов подтверждает человек.',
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
