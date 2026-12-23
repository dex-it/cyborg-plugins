import type { Agent, PluginModule } from '@cyborg-harness/contracts';

// Второй поставщик cyborg.agent (пилот ядра playground/plugins/agent-shell): сессия в обычной оболочке без модели - только запуск и вывод,
// ни событий, ни истории, ни продолжения. Запускается оболочка входа человека, интерактивной и с его профилем.
const ARGS = ['-i', '-l'];

const agent: Agent = {
  facts: async () => ({ id: 'shell', title: 'Оболочка', found: true, capabilities: { resume: false, history: false, events: false } }),
  launch: async (request) => {
    // Поручение выполнять некому: набранное в оболочку исполнилось бы как команда, а молча потерянное человек счёл бы переданным.
    if (request.prompt !== undefined) throw new Error('Оболочка не принимает поручение: выберите агента с моделью');
    return { program: '$SHELL', args: [...ARGS], cwd: request.cwd, env: {} };
  },
  watch: () => ({ dispose: () => undefined }),
  ended: async (_sessionId, exit) => (exit.code === 127 ? { kind: 'notFound', message: 'оболочка вышла с кодом 127: программа не найдена' } : null),
  history: async () => [],
};

const plugin: PluginModule = {
  activate(ctx) {
    ctx.contracts.provide('cyborg.agent', '1.0', agent);
    return undefined;
  },
};

export default plugin;
