import type { AgentTool, PluginModule } from '@cyborg-harness/contracts';
import { DESCRIPTION_MAX, LABEL_MAX, readSuggestions, SUGGEST_MAX, SUGGEST_PROMPT, SUGGEST_TOOL } from './suggestions.ts';

// Кнопки следующих шагов от модели (M-18): инструмент агента (`cyborg.agent-tool`) и фрагмент промпта о нём (`cyborg.session-prompt`).
// Плагин только проверяет предложенное; кнопки показывает, отправляет и снимает потребитель (`sessions`).

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Описание и схема попадают в контекст агента до вызова: коротко и только о том, что делает инструмент.
const tool: AgentTool = {
  tools: () => [
    {
      name: SUGGEST_TOOL,
      description:
        'Показать человеку под этой сессией кнопки следующих шагов. Кнопку нажимает только человек: реплика попадает в ввод сессии, с submit - отправляется. Вызывай последним действием хода и только когда следующие шаги понятны.',
      inputSchema: {
        type: 'object',
        properties: {
          actions: {
            type: 'array',
            maxItems: SUGGEST_MAX,
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: `Подпись кнопки до ${String(LABEL_MAX)} знаков` },
                text: { type: 'string', description: 'Реплика человека к тебе, одной строкой, не начинается с «!»' },
                submit: { type: 'boolean', description: 'true - реплику можно отправить без правки' },
                description: { type: 'string', description: `Подсказка кнопки до ${String(DESCRIPTION_MAX)} знаков` },
              },
              required: ['label', 'text'],
            },
          },
        },
        required: ['actions'],
      },
    },
  ],
  call(name, input) {
    const raw = isRecord(input) ? input.actions : undefined;
    if (name !== SUGGEST_TOOL || !Array.isArray(raw)) return Promise.resolve({ text: 'ожидается { "actions": [{ "label", "text", "submit"? }] }', isError: true });
    const actions = readSuggestions(raw);
    // Результат вызова виден в терминале под строкой инструмента: это «строка кнопок» ai-cyborg (D-44), только принятые подписи. Markdown там не рисуется,
    // поэтому без разметки; управляющих символов в подписях нет (readSuggestions).
    const line = `✦ Дальше: ${actions.map((a) => `«${a.label}»`).join(', ')}`;
    return Promise.resolve({ text: actions.length > 0 ? line : 'кнопок нет: ни одна запись не прошла проверку', actions });
  },
};

const plugin: PluginModule = {
  activate(ctx) {
    ctx.contracts.provide('cyborg.agent-tool', '1.0', tool);
    ctx.contracts.provide('cyborg.session-prompt', '1.0', { fragment: () => SUGGEST_PROMPT });
    return undefined;
  },
};

export default plugin;
